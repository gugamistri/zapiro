import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { decryptText, encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const LID = "70000000000001@lid";

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, opts: { fromMe?: boolean; text?: string; hoursAgo?: number } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: opts.fromMe ?? false, ID: id },
      messageTimestamp: secsAgo(opts.hoursAgo ?? 1),
      pushName: "NomeSecreto",
      message: { conversation: opts.text ?? "texto secreto " + id },
    },
  };
}

function sync(conversations: unknown[], syncType: number | string = 3) {
  return { Data: { syncType, conversations } };
}

async function setup() {
  const db = await createPgliteDb();
  await migrate(db);
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://127.0.0.1:3333",
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const store = new Store(db, config, wuz, createTranscriber(config), cache);
  const user = await store.ensureUser("pending-anchor@example.com");
  await startPhonePairing(store, config, user.id, "5511999999999");
  await db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  return { db, config, wuz, cache, store, user };
}

async function rawAnchor(db: Db, store: Store, userId: string, jid: string): Promise<string | null> {
  const result = await db.query<{ sync_anchor_enc: string | null }>(
    "SELECT sync_anchor_enc FROM chats WHERE user_id = $1 AND jid_hash = $2",
    [userId, store.jidHash(jid)],
  );
  return result.rows[0]?.sync_anchor_enc ?? null;
}

function decodeAnchor(blob: string, config: { messageEncryptionKey: Buffer }): { id: string; fromMe: boolean; ts: number; sender?: string } {
  return JSON.parse(decryptText(config.messageEncryptionKey, blob)) as { id: string; fromMe: boolean; ts: number; sender?: string };
}

async function pendingRows(db: Db, userId: string) {
  const result = await db.query<{ chat_hash: string; anchor_enc: string }>(
    "SELECT chat_hash, anchor_enc FROM pending_sync_anchors WHERE user_id = $1 ORDER BY chat_hash",
    [userId],
  );
  return result.rows;
}

async function setPersistedAnchor(
  db: Db,
  store: Store,
  config: { messageEncryptionKey: Buffer },
  userId: string,
  jid: string,
  anchor: { id: string; fromMe: boolean; ts: number; sender?: string },
): Promise<void> {
  const blob = encryptText(
    config.messageEncryptionKey,
    JSON.stringify({
      id: anchor.id,
      fromMe: anchor.fromMe,
      ts: anchor.ts,
      ...(anchor.sender ? { sender: anchor.sender } : {}),
    }),
  );
  await db.query(
    "UPDATE chats SET sync_anchor_enc = $3 WHERE user_id = $1 AND jid_hash = $2",
    [userId, store.jidHash(jid), blob],
  );
}

async function runExactSequence(
  createdBy: "upsert" | "contacts",
): Promise<void> {
  const { db, config, wuz, cache, store, user } = await setup();
  const now = Date.now();
  const newestTs = secsAgo(72, now) * 1000;
  const olderTs = secsAgo(96, now) * 1000;

  // 1. HistorySync com a mensagem mais nova chega antes de existir linha em chats.
  await store.ingestHistorySyncEvent(
    user.id,
    sync([{ ID: LIA, messages: [hmsg("3AFE", LIA, { hoursAgo: 72, text: "conteúdo mais novo" })] }]),
    now,
  );
  expect(await store.getChat(user.id, LIA)).toBeNull();
  const pending = await pendingRows(db, user.id);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.chat_hash).toBe(store.jidHash(LIA));
  expect(pending[0]!.anchor_enc).not.toContain("3AFE");
  expect(pending[0]!.anchor_enc).not.toContain("conteúdo mais novo");
  expect(decodeAnchor(pending[0]!.anchor_enc, config)).toMatchObject({ id: "3AFE", fromMe: false, ts: newestTs });

  // 2. A conversa é criada depois (upsertChat ou importação de contatos).
  if (createdBy === "upsert") {
    await store.upsertChat(user.id, { jid: LIA, isGroup: false });
  } else {
    wuz.contactsList = [{ jid: LIA, name: "Lia", source: "agenda" }];
    await store.syncContactNames(user.id, undefined, true);
  }
  expect(await store.getChat(user.id, LIA)).not.toBeNull();
  expect(await pendingRows(db, user.id)).toHaveLength(0);
  expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
    id: "3AFE",
    ts: newestTs,
  });

  // 3. Um lote on-demand traz uma mensagem mais antiga (AC9FDD): não regride a âncora.
  await store.ingestHistorySyncEvent(
    user.id,
    sync([{ ID: LIA, messages: [hmsg("AC9FDD", LIA, { hoursAgo: 96, text: "antiga" })] }], "ON_DEMAND"),
    now,
  );
  expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({ id: "3AFE" });
  expect(olderTs).toBeLessThan(newestTs);

  // 4. Redis é apagado (recreação no deploy): a âncora nova continua no banco.
  await cache.clearUser(user.id);
  expect(await cache.getAnchor(user.id, store.jidHash(LIA))).toBeNull();
  expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
    id: "3AFE",
    ts: newestTs,
  });

  // sync e fetch-by-id escolhem a mesma âncora mais nova guardada no banco.
  expect(await store.findRecentSyncAnchor(user.id, LIA)).toMatchObject({ waId: "3AFE", sentAtMs: newestTs });
  expect(await store.findSyncAnchor(user.id, LIA)).toMatchObject({ waId: "3AFE", sentAtMs: newestTs });
  expect(await store.requestLatestMissingMessage(user.id, LIA)).toBe(true);
  expect(wuz.unavailableRequests[0]).toMatchObject({ chat: LIA, id: "3AFE" });
  await db.close();
}

describe("âncora pendente antes de a conversa existir", () => {
  it("HistorySync antes da conversa -> upsertChat -> on-demand antiga -> Redis apagado mantém a mais nova", async () => {
    await runExactSequence("upsert");
  });

  it("HistorySync antes da conversa -> importação de contatos -> on-demand antiga -> Redis apagado mantém a mais nova", async () => {
    await runExactSequence("contacts");
  });

  it("aliases @lid/telefone compartilham a pendência e a âncora mais nova", async () => {
    const { db, config, cache, store, user } = await setup();
    const now = Date.now();
    const newestTs = secsAgo(72, now) * 1000;
    await store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, lidJID: LID, messages: [hmsg("alias-new", LIA, { hoursAgo: 72 })] }]),
      now,
    );
    expect(await pendingRows(db, user.id)).toHaveLength(2);

    // Cria primeiro a linha @lid: a pendência é aplicada nela e nas duas chaves é consumida.
    await store.upsertChat(user.id, { jid: LID, isGroup: false });
    expect(await pendingRows(db, user.id)).toHaveLength(0);
    expect(decodeAnchor((await rawAnchor(db, store, user.id, LID))!, config)).toMatchObject({
      id: "alias-new",
      ts: newestTs,
    });

    // Criar a linha do telefone depois propaga a âncora mais nova conhecida entre os aliases.
    await store.upsertChat(user.id, { jid: LIA, isGroup: false });
    expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
      id: "alias-new",
      ts: newestTs,
    });

    // Âncora mais nova no Redis do @lid é considerada ao ler pelo telefone e reparada no banco.
    const newerTs = now - HOUR;
    await cache.putAnchor(
      user.id,
      store.jidHash(LID),
      { waId: "alias-lid-newer", fromMe: false, sentAtMs: newerTs, senderJid: LID },
      now + HOUR,
    );
    expect(await store.findRecentSyncAnchor(user.id, LIA)).toMatchObject({ waId: "alias-lid-newer", sentAtMs: newerTs });
    expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
      id: "alias-lid-newer",
      ts: newerTs,
    });
    // Sem mensagens no cache, a paginação some e a âncora técnica mais nova entre aliases é usada.
    await cache.clearUser(user.id);
    expect(await store.findSyncAnchor(user.id, LIA)).toMatchObject({ waId: "alias-lid-newer", sentAtMs: newerTs });
    await db.close();
  });

  it("conversa bloqueada (inclusive por alias) não guarda pendência nem aplica âncora", async () => {
    const { db, store, user } = await setup();
    const now = Date.now();

    // Conversa bloqueada já existente: nem o HistorySync nem o ao vivo guardam pendência.
    await store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await store.setChatPermission(user.id, BOB, "blocked");
    await store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: BOB, messages: [hmsg("bob-old", BOB, { hoursAgo: 72 })] }]),
      now,
    );
    await store.ingestParsed(user.id, {
      waId: "bob-live",
      chatJid: BOB,
      senderJid: BOB,
      senderName: "Bob",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "bloqueado",
      sentAt: new Date(now - HOUR),
      media: null,
    });
    expect(await pendingRows(db, user.id)).toHaveLength(0);
    expect(await rawAnchor(db, store, user.id, BOB)).toBeNull();

    // Bloqueio de um alias vale para o par: mensagem no telefone não vira pendência.
    await store.upsertChat(user.id, { jid: LID, isGroup: false });
    await store.setChatPermission(user.id, LID, "blocked");
    await store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, lidJID: LID, messages: [hmsg("alias-old", LIA, { hoursAgo: 72 })] }]),
      now,
    );
    expect(await pendingRows(db, user.id)).toHaveLength(0);
    expect(await rawAnchor(db, store, user.id, LID)).toBeNull();
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();

    // Bloquear apaga pendências relacionadas existentes.
    const phoneJid = "5511933334444@s.whatsapp.net";
    await store.upsertChat(user.id, { jid: phoneJid, isGroup: false });
    const pendingBlob = encryptText(
      store.config.messageEncryptionKey,
      JSON.stringify({ id: "pending-blocked", fromMe: false, ts: now - 2 * HOUR }),
    );
    await db.query(
      "INSERT INTO pending_sync_anchors (user_id, chat_hash, anchor_enc) VALUES ($1, $2, $3)",
      [user.id, store.jidHash(phoneJid), pendingBlob],
    );
    expect(await pendingRows(db, user.id)).toHaveLength(1);
    await store.setChatPermission(user.id, phoneJid, "blocked");
    expect(await pendingRows(db, user.id)).toHaveLength(0);
    await db.close();
  });

  it("repara no banco a âncora mais antiga a partir do Redis em sync/fetch-by-id", async () => {
    const { db, config, wuz, cache, store, user } = await setup();
    await store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const now = Date.now();
    const oldTs = now - 10 * HOUR;
    const newTs = now - HOUR;
    await setPersistedAnchor(db, store, config, user.id, LIA, { id: "db-old", fromMe: false, ts: oldTs });
    await cache.putAnchor(
      user.id,
      store.jidHash(LIA),
      { waId: "redis-new", fromMe: false, sentAtMs: newTs, senderJid: LIA },
      now + HOUR,
    );

    let requestedId: string | undefined;
    wuz.onHistoryRequest = async (input) => {
      requestedId = input.oldestMsgId;
      await store.ingestHistorySyncEvent(user.id, sync([], "ON_DEMAND"));
    };
    const synced = await store.syncChatHistory(user.id, LIA, 10, 50);
    expect(synced.status).toBe("synced");
    expect(requestedId).toBe("redis-new");
    expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
      id: "redis-new",
      ts: newTs,
    });

    // Repete o cenário para o fetch-by-id (pedido da mensagem mais recente pelo id).
    await setPersistedAnchor(db, store, config, user.id, LIA, { id: "db-old-2", fromMe: false, ts: oldTs });
    await cache.putAnchor(
      user.id,
      store.jidHash(LIA),
      { waId: "redis-new-2", fromMe: false, sentAtMs: newTs, senderJid: LIA },
      now + HOUR,
    );
    expect(await store.requestLatestMissingMessage(user.id, LIA)).toBe(true);
    expect(wuz.unavailableRequests.at(-1)).toMatchObject({ chat: LIA, id: "redis-new-2" });
    expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
      id: "redis-new-2",
      ts: newTs,
    });
    await db.close();
  });

  it("escolhe a âncora mais nova entre Redis e banco (inclusive quando o banco é mais novo)", async () => {
    const { db, config, wuz, cache, store, user } = await setup();
    await store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const now = Date.now();
    const oldTs = now - 10 * HOUR;
    const newTs = now - HOUR;
    await cache.putAnchor(
      user.id,
      store.jidHash(LIA),
      { waId: "redis-old", fromMe: false, sentAtMs: oldTs, senderJid: LIA },
      now + HOUR,
    );
    await setPersistedAnchor(db, store, config, user.id, LIA, { id: "db-new", fromMe: false, ts: newTs });
    expect(await store.findSyncAnchor(user.id, LIA)).toMatchObject({ waId: "db-new", sentAtMs: newTs });
    expect(await store.findRecentSyncAnchor(user.id, LIA)).toMatchObject({ waId: "db-new", sentAtMs: newTs });
    expect(decodeAnchor((await rawAnchor(db, store, user.id, LIA))!, config)).toMatchObject({
      id: "db-new",
      ts: newTs,
    });
    expect(await store.requestLatestMissingMessage(user.id, LIA)).toBe(true);
    expect(wuz.unavailableRequests.at(-1)).toMatchObject({ chat: LIA, id: "db-new" });
    await db.close();
  });

  it("Desconectar e apagar tudo remove pendências e limpeza antiga expira em 30 dias", async () => {
    const { db, store, user } = await setup();
    const now = Date.now();
    await store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("wipe-pending", LIA, { hoursAgo: 72 })] }]),
      now,
    );
    expect(await pendingRows(db, user.id)).toHaveLength(1);
    await disconnectAndWipe(store, user.id);
    expect(await pendingRows(db, user.id)).toHaveLength(0);

    await store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: BOB, messages: [hmsg("old-pending", BOB, { hoursAgo: 72 })] }]),
      now,
    );
    expect(await pendingRows(db, user.id)).toHaveLength(1);
    await db.query(
      "UPDATE pending_sync_anchors SET updated_at = NOW() - INTERVAL '31 days' WHERE user_id = $1",
      [user.id],
    );
    await store.purgeExpired();
    expect(await pendingRows(db, user.id)).toHaveLength(0);
    await db.close();
  });

  it("revogação apaga a âncora pendente que apontava para a mensagem revogada", async () => {
    const { db, store, user } = await setup();
    const now = Date.now();
    await store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("pending-rev", LIA, { hoursAgo: 72 })] }]),
      now,
    );
    expect(await pendingRows(db, user.id)).toHaveLength(1);
    await store.ingestParsed(user.id, {
      waId: "rev-action",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "[mensagem apagada]",
      sentAt: new Date(now),
      media: null,
      revokeTargetId: "pending-rev",
    });
    expect(await pendingRows(db, user.id)).toHaveLength(0);
    await db.close();
  });
});
