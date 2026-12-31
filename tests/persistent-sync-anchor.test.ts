import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { decryptText, sha256Hex } from "../src/crypto.js";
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
const GROUP = "120363000000000001@g.us";
const OWNER_PHONE = "5511900000001";
const OWNER_PHONE_JID = `${OWNER_PHONE}@s.whatsapp.net`;
const OWNER_LID = "40000000000001@lid";

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, opts: { fromMe?: boolean; text?: string; hoursAgo?: number; participant?: string } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: opts.fromMe ?? false, ID: id, ...(opts.participant ? { participant: opts.participant } : {}) },
      messageTimestamp: secsAgo(opts.hoursAgo ?? 1),
      pushName: "NomeSecreto",
      message: { conversation: opts.text ?? "texto secreto " + id },
    },
  };
}

function sync(conversations: unknown[], syncType: number | string = 3) {
  return { Data: { syncType, conversations } };
}

async function setup(phone = "5511999999999") {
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
  const user = await store.ensureUser("anchor@example.com");
  await startPhonePairing(store, config, user.id, phone);
  await db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  return { db, config, wuz, cache, store, user };
}

function parsedMessage(waId: string, chatJid: string, text: string, sentAt: Date, fromMe = false) {
  return {
    waId,
    chatJid,
    senderJid: chatJid,
    senderName: "Lia",
    fromMe,
    isGroup: chatJid.endsWith("@g.us"),
    kind: "text" as const,
    text,
    sentAt,
    media: null,
  };
}

async function rawAnchor(db: Db, store: Store, userId: string, jid: string): Promise<string | null> {
  const result = await db.query<{ sync_anchor_enc: string | null }>(
    "SELECT sync_anchor_enc FROM chats WHERE user_id = $1 AND jid_hash = $2",
    [userId, store.jidHash(jid)],
  );
  return result.rows[0]?.sync_anchor_enc ?? null;
}

function decodeAnchor(config: { messageEncryptionKey: Buffer }, blob: string): { id: string; fromMe: boolean; ts: number; sender?: string } {
  return JSON.parse(decryptText(config.messageEncryptionKey, blob)) as { id: string; fromMe: boolean; ts: number; sender?: string };
}

describe("âncora de sincronização persistida no Postgres", () => {
  it("conversa liberada: grava referência cifrada sem conteúdo e sync_chat_history funciona após limpar o cache", async () => {
    const { db, config, wuz, cache, store, user } = await setup();
    const sentAt = new Date(Date.now() - 2 * HOUR);
    await store.ingestParsed(user.id, parsedMessage("live-1", LIA, "conteúdo ultra secreto", sentAt, true));

    const blob = await rawAnchor(db, store, user.id, LIA);
    expect(blob).toBeTruthy();
    expect(blob!.startsWith("v1.")).toBe(true);
    expect(blob).not.toContain("live-1");
    expect(blob).not.toContain("ultra secreto");
    expect(decodeAnchor(config, blob!)).toEqual({ id: "live-1", fromMe: true, ts: sentAt.getTime(), sender: LIA });

    await store.clearMessageCache(user.id);
    expect(await cache.getAnchor(user.id, store.jidHash(LIA))).toBeNull();
    expect(await store.listMessages(user.id, LIA, 10, false)).toEqual([]);
    expect(await rawAnchor(db, store, user.id, LIA)).toBe(blob);

    const found = await store.findSyncAnchor(user.id, LIA);
    expect(found).toMatchObject({ waId: "live-1", fromMe: true, sentAtMs: sentAt.getTime(), source: "anchor" });
    const recent = await store.findRecentSyncAnchor(user.id, LIA);
    expect(recent).toMatchObject({ waId: "live-1", source: "anchor" });

    const result = await store.syncChatHistory(user.id, LIA, 30, 50);
    expect(result.status).not.toBe("no_anchor");
    expect(wuz.historyRequests).toHaveLength(1);
    expect(wuz.historyRequests[0]).toMatchObject({
      chatJid: LIA,
      count: 30,
      oldestMsgId: "live-1",
      oldestMsgFromMe: true,
      oldestMsgTimestampMs: sentAt.getTime(),
    });
    await db.close();
  });

  it("HistorySync grava e só atualiza a referência persistida com mensagem mais nova", async () => {
    const { db, config, store, user } = await setup();
    await store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [
      hmsg("h-old", LIA, { hoursAgo: 5 }),
      hmsg("h-new", LIA, { hoursAgo: 1, fromMe: true }),
    ] }]));
    const first = await rawAnchor(db, store, user.id, LIA);
    expect(first).toBeTruthy();
    const decodedFirst = decodeAnchor(config, first!);
    expect(decodedFirst).toMatchObject({ id: "h-new", fromMe: true });
    expect(first).not.toContain("texto secreto");

    // Lote posterior só com mensagem mais antiga não regride a referência.
    await store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("h-older", LIA, { hoursAgo: 8 })] }]));
    expect(decodeAnchor(config, (await rawAnchor(db, store, user.id, LIA))!)).toEqual(decodedFirst);

    // Lote com mensagem mais nova substitui a referência.
    await store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [
      hmsg("h-old-again", LIA, { hoursAgo: 4 }),
      hmsg("h-newest", LIA, { hoursAgo: 0.2 }),
    ] }]));
    const newest = decodeAnchor(config, (await rawAnchor(db, store, user.id, LIA))!);
    expect(newest).toMatchObject({ id: "h-newest", fromMe: false });
    expect(newest.ts).toBeGreaterThan(decodedFirst.ts);
    await db.close();
  });

  it("conversa bloqueada nunca guarda a referência; bloquear depois apaga e modo não deixa âncora em conversa não legível", async () => {
    const { db, store, user } = await setup();

    // Conversa bloqueada desde o início (inclusive por HistorySync).
    await store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await store.setChatPermission(user.id, BOB, "blocked");
    await store.ingestParsed(user.id, parsedMessage("bob-live", BOB, "conteúdo bloqueado", new Date()));
    expect(await rawAnchor(db, store, user.id, BOB)).toBeNull();
    await store.ingestHistorySyncEvent(user.id, sync([{ ID: BOB, messages: [hmsg("bob-hist", BOB)] }]));
    expect(await rawAnchor(db, store, user.id, BOB)).toBeNull();

    // Conversa liberada guarda referência; bloquear depois apaga.
    await store.ingestParsed(user.id, parsedMessage("lia-live", LIA, "liberado", new Date()));
    expect(await rawAnchor(db, store, user.id, LIA)).toBeTruthy();
    await store.setChatPermission(user.id, LIA, "blocked");
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    await store.ingestParsed(user.id, parsedMessage("lia-blocked", LIA, "não deve gravar", new Date()));
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();

    // Bloqueio em lote também zera a coluna no mesmo UPDATE.
    await store.setChatPermission(user.id, GROUP, "read");
    await store.ingestParsed(user.id, parsedMessage("g-live", GROUP, "grupo", new Date(), false));
    expect(await rawAnchor(db, store, user.id, GROUP)).toBeTruthy();
    await store.setAllChatPermissions(user.id, "groups", "blocked");
    expect(await rawAnchor(db, store, user.id, GROUP)).toBeNull();

    // Troca de modo não deixa referência em conversa não legível.
    await store.setPermissionMode(user.id, "allowlist");
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    expect(await rawAnchor(db, store, user.id, BOB)).toBeNull();
    expect(await rawAnchor(db, store, user.id, GROUP)).toBeNull();
    await store.setPermissionMode(user.id, "except_blocked");
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    await db.close();
  });

  it("Desconectar e apagar tudo remove a referência persistida e a linha da conversa", async () => {
    const { db, cache, store, user } = await setup();
    await store.ingestParsed(user.id, parsedMessage("wipe-live", LIA, "para apagar", new Date()));
    expect(await rawAnchor(db, store, user.id, LIA)).toBeTruthy();
    await disconnectAndWipe(store, user.id);
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    const rows = await db.query("SELECT 1 FROM chats WHERE user_id = $1", [user.id]);
    expect(rows.rows).toHaveLength(0);
    expect(await cache.getAnchor(user.id, store.jidHash(LIA))).toBeNull();
    await db.close();
  });

  it("revogação apaga a referência persistida e a âncora técnica quando apontam para a mensagem revogada", async () => {
    const { db, cache, store, user } = await setup();
    await store.ingestParsed(user.id, parsedMessage("rev-1", LIA, "vai ser revogada", new Date()));
    expect(decodeAnchor(store.config, (await rawAnchor(db, store, user.id, LIA))!)).toMatchObject({ id: "rev-1" });
    expect(await cache.getAnchor(user.id, store.jidHash(LIA))).toMatchObject({ waId: "rev-1" });
    await store.ingestParsed(user.id, {
      ...parsedMessage("rev-action", LIA, "[mensagem apagada]", new Date()),
      revokeTargetId: "rev-1",
    });
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    expect(await cache.getAnchor(user.id, store.jidHash(LIA))).toBeNull();
    await db.close();
  });

  it("bloquear um identificador do par @lid <-> telefone apaga a referência persistida dos dois", async () => {
    const { db, store, user } = await setup();
    const lid = "70000000000001@lid";
    await store.ingestParsed(user.id, {
      ...parsedMessage("phone-1", LIA, "telefone", new Date(Date.now() - 2 * HOUR)),
      altChatJid: lid,
    });
    await store.ingestParsed(user.id, {
      ...parsedMessage("lid-1", lid, "lid", new Date(Date.now() - HOUR)),
      altChatJid: LIA,
    });
    expect(await rawAnchor(db, store, user.id, LIA)).toBeTruthy();
    expect(await rawAnchor(db, store, user.id, lid)).toBeTruthy();

    await store.setChatPermission(user.id, LIA, "blocked");
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    expect(await rawAnchor(db, store, user.id, lid)).toBeNull();

    // Ao gravar na linha @lid com o telefone conhecido bloqueado, não persiste e limpa as duas linhas.
    await store.ingestParsed(user.id, parsedMessage("lid-2", lid, "bloqueada", new Date()));
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    expect(await rawAnchor(db, store, user.id, lid)).toBeNull();

    // Bloqueio no @lid também apaga a referência persistida do telefone.
    await store.setChatPermission(user.id, LIA, "read");
    await store.setChatPermission(user.id, lid, "read");
    await store.ingestParsed(user.id, parsedMessage("phone-2", LIA, "liberado", new Date()));
    await store.ingestParsed(user.id, parsedMessage("lid-3", lid, "liberado", new Date()));
    expect(await rawAnchor(db, store, user.id, LIA)).toBeTruthy();
    expect(await rawAnchor(db, store, user.id, lid)).toBeTruthy();
    await store.setChatPermission(user.id, lid, "blocked");
    expect(await rawAnchor(db, store, user.id, LIA)).toBeNull();
    expect(await rawAnchor(db, store, user.id, lid)).toBeNull();
    await db.close();
  });

  it("funde @lid no telefone mantendo a referência persistida mais recente (ou NULL se ficar bloqueado)", async () => {
    const { db, store, wuz, user } = await setup(OWNER_PHONE);
    await store.upsertChat(user.id, { jid: OWNER_PHONE_JID, name: "Dono (você)", isGroup: false });
    await store.upsertChat(user.id, { jid: OWNER_LID, name: null, isGroup: false });
    const older = new Date(Date.now() - 2 * HOUR);
    const newer = new Date(Date.now() - HOUR);
    await store.ingestParsed(user.id, parsedMessage("phone-anchor", OWNER_PHONE_JID, "antiga", older));
    await store.ingestParsed(user.id, parsedMessage("lid-anchor", OWNER_LID, "nova", newer));
    wuz.lidByPhone.set(OWNER_PHONE, OWNER_LID);
    wuz.contactsList = [];
    await store.syncContactNames(user.id);
    expect(await store.getChat(user.id, OWNER_LID)).toBeNull();
    expect(decodeAnchor(store.config, (await rawAnchor(db, store, user.id, OWNER_PHONE_JID))!)).toMatchObject({
      id: "lid-anchor",
      ts: newer.getTime(),
    });

    // Se a permissão resultante for bloqueada, a linha do telefone fica sem referência.
    await store.setChatPermission(user.id, OWNER_PHONE_JID, "blocked");
    await store.ingestParsed(user.id, parsedMessage("phone-new", OWNER_PHONE_JID, "bloqueada", new Date()));
    expect(await rawAnchor(db, store, user.id, OWNER_PHONE_JID)).toBeNull();
    await store.ingestParsed(user.id, parsedMessage("lid-new", OWNER_LID, "lid", new Date()));
    // O par @lid <-> telefone é conhecido; bloquear o telefone também impede gravar na linha @lid.
    expect(await rawAnchor(db, store, user.id, OWNER_LID)).toBeNull();
    // Bloqueio no alias impede gravar na linha principal e limpa o alias.
    await store.ingestParsed(user.id, {
      ...parsedMessage("incoming", OWNER_PHONE_JID, "com alias bloqueado", new Date()),
      altChatJid: OWNER_LID,
    });
    expect(await rawAnchor(db, store, user.id, OWNER_LID)).toBeNull();
    await db.close();
  });

  it("migração adiciona a coluna de forma idempotente", async () => {
    const db = await createPgliteDb();
    const old = await createPgliteDb();
    try {
      await migrate(db);
      await migrate(db);
      const column = await db.query<{ n: string | number }>(
        "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'chats' AND column_name = 'sync_anchor_enc'",
      );
      expect(Number(column.rows[0]?.n)).toBe(1);
      await migrate(old);
      const second = await old.query<{ n: string | number }>(
        "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'chats' AND column_name = 'sync_anchor_enc'",
      );
      expect(Number(second.rows[0]?.n)).toBe(1);
    } finally {
      await db.close();
      await old.close();
    }
  });
});
