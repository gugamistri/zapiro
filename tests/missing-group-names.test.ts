import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { parseMessageEvent } from "../src/events.js";
import { isBroadcastJid } from "../src/phone.js";
import { participantsLabel, Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { chatDisplayLabel } from "../src/views/layout.js";
import { parseGroupInfo } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

// Casos de regressão com dados fictícios: um grupo sem assunto e dois JIDs @broadcast
// gravados como grupo porque o WhatsApp marca essas mensagens com IsGroup=true.
const UNNAMED_GROUP = "120363000000000202@g.us";
const NAMED_GROUP = "120363000000000101@g.us";
const BROADCAST_LIST = "1000000001@broadcast";
const STATUS = "status@broadcast";
const NEWSLETTER = "120363000000000999@newsletter";

let db: Db;
let store: Store;
let wuz: FakeWuzapi;
let server: Server;
let base: string;

async function seedConnected(email: string, phone = "5511900000001") {
  const user = await store.ensureUser(email);
  const { startPhonePairing } = await import("../src/pairing.js");
  await startPhonePairing(store, store.config, user.id, phone);
  wuz.loggedIn = true;
  wuz.connected = true;
  await db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  await store.setAccountPhone(user.id, phone);
  return user;
}

/** Insere direto no banco uma linha antiga (antes da correção) de Status/lista de transmissão como grupo. */
async function insertLegacyBroadcastGroup(userId: string, jid: string, permission: string) {
  const { encryptText, keyedHash } = await import("../src/crypto.js");
  await db.query(
    "INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at) VALUES ($1, $2, $3, NULL, TRUE, $4, NOW())",
    [userId, keyedHash(store.config.messageEncryptionKey, "jid", jid), encryptText(store.config.messageEncryptionKey, jid), permission],
  );
}

function liveEvent(chat: string, isGroup: boolean) {
  return {
    Info: { Chat: chat, ID: "m-" + Math.random(), IsGroup: isGroup, IsFromMe: false, Sender: "5511900000002@s.whatsapp.net", PushName: "Alguém", Timestamp: new Date().toISOString() },
    Message: { conversation: "oi" },
  };
}

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  wuz = new FakeWuzapi();
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  base = "http://127.0.0.1:" + port;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  store = new Store(db, config, wuz, createTranscriber(config));
  const app = createApp({ config, store, auth: createTestAuth() });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await db.close();
});

describe("Status, listas de transmissão e canais", () => {
  it("reconhece @broadcast e @newsletter", () => {
    expect(isBroadcastJid(STATUS)).toBe(true);
    expect(isBroadcastJid(BROADCAST_LIST)).toBe(true);
    expect(isBroadcastJid(NEWSLETTER)).toBe(true);
    expect(isBroadcastJid(UNNAMED_GROUP)).toBe(false);
    expect(isBroadcastJid("5511999999999@s.whatsapp.net")).toBe(false);
  });

  it("evento ao vivo de Status/lista de transmissão (IsGroup=true) é ignorado", () => {
    expect(parseMessageEvent(liveEvent(STATUS, true))).toBeNull();
    expect(parseMessageEvent(liveEvent(BROADCAST_LIST, true))).toBeNull();
    expect(parseMessageEvent(liveEvent(UNNAMED_GROUP, true))?.chatJid).toBe(UNNAMED_GROUP);
  });

  it("não grava Status/lista de transmissão como grupo", async () => {
    const user = await seedConnected("broadcast-ingest@example.com");
    await store.ingestWebhookEvent(user.id, liveEvent(STATUS, true));
    await store.ingestWebhookEvent(user.id, liveEvent(BROADCAST_LIST, true));
    await store.upsertChat(user.id, { jid: NEWSLETTER, isGroup: true });
    expect(await store.getChat(user.id, STATUS)).toBeNull();
    expect(await store.getChat(user.id, BROADCAST_LIST)).toBeNull();
    expect(await store.getChat(user.id, NEWSLETTER)).toBeNull();
  });

  it("linhas antigas de Status/lista gravadas como grupo somem da aba Grupos e das contagens", async () => {
    const email = "broadcast-legado@example.com";
    const user = await seedConnected(email);
    await store.upsertChat(user.id, { jid: NAMED_GROUP, isGroup: true, name: "Família" });
    await insertLegacyBroadcastGroup(user.id, BROADCAST_LIST, "read");
    await insertLegacyBroadcastGroup(user.id, STATUS, "blocked");

    const counts = await store.getChatTabCounts(user.id, true);
    expect(counts).toEqual({ all: 1, reply: 0, read: 1, blocked: 0 });

    const page = await store.listChatsPage(user.id, { isGroup: true, limit: 40, offset: 0 });
    expect(page.items.map((c) => c.jid)).toEqual([NAMED_GROUP]);
    expect(page.total).toBe(1);
    expect(page.hasMore).toBe(false);

    const cookie = await testAuthCookie(email);
    const html = await (await fetch(base + "/?tab=grupos", { headers: { cookie } })).text();
    expect(html).toContain("Família");
    expect(html).not.toContain("1000••••0001");
    expect(html).not.toContain(">••••<");
    expect(html).toContain("Todos (1)");

    const summary = await store.getPrivacySummary(user.id, { includeMessageCache: false });
    expect(summary.groupChats).toBe(1);
  });
});

describe("grupo sem assunto", () => {
  it("lê nome e participantes de /group/info", () => {
    const info = parseGroupInfo({
      JID: UNNAMED_GROUP,
      Name: "",
      Participants: [
        { JID: "200000000000001@lid", PhoneNumber: "5511900000002@s.whatsapp.net", DisplayName: "" },
        { JID: "200000000000002@lid", PhoneNumber: "5511900000001@s.whatsapp.net", DisplayName: "" },
      ],
    });
    expect(info).toEqual({
      jid: UNNAMED_GROUP,
      name: "",
      participants: [
        { phoneJid: "5511900000002@s.whatsapp.net", lidJid: "200000000000001@lid", displayName: null },
        { phoneJid: "5511900000001@s.whatsapp.net", lidJid: "200000000000002@lid", displayName: null },
      ],
    });
    expect(parseGroupInfo(null)).toBeNull();
  });

  it("monta o rótulo pelos participantes, sem o próprio dono", () => {
    const contacts = new Map([
      ["5511900000002", "Alberto Andrade"],
      ["5511900000001", "Gabriel Monteiro"],
      ["5511900000003", "André Martins Exemplo"],
      ["5511900000004", "Carlos Barros"],
    ]);
    const participants = [
      { phoneJid: "5511900000002@s.whatsapp.net", displayName: null },
      { phoneJid: "5511900000001@s.whatsapp.net", displayName: null },
      { phoneJid: "5511900000003@s.whatsapp.net", displayName: null },
      { phoneJid: "5511900000004@s.whatsapp.net", displayName: null },
    ];
    expect(participantsLabel(participants, contacts, "5511900000001")).toBe("Alberto Andrade, André Martins Exemplo e Carlos Barros");
    const many = new Map([...contacts, ["5511911111111", "Outro"], ["5511922222222", "Mais Um"]]);
    expect(participantsLabel([...participants, { phoneJid: "5511911111111@s.whatsapp.net", displayName: null }, { phoneJid: "5511922222222@s.whatsapp.net", displayName: null }], many, "5511900000001"))
      .toBe("Alberto Andrade, André Martins Exemplo, Carlos Barros e mais 2");
    expect(participantsLabel(participants, new Map(), null)).toBeNull();
  });

  it("nomeia grupo sem assunto via /group/info quando /group/list não traz o nome (ou falha)", async () => {
    const user = await seedConnected("grupo-sem-assunto@example.com");
    await store.upsertChat(user.id, { jid: UNNAMED_GROUP, isGroup: true });
    await store.upsertChat(user.id, { jid: "5511900000002@s.whatsapp.net", isGroup: false, name: "Alberto Andrade" });
    await store.upsertChat(user.id, { jid: "5511900000003@s.whatsapp.net", isGroup: false, name: "André Martins Exemplo" });
    await store.upsertChat(user.id, { jid: "5511900000004@s.whatsapp.net", isGroup: false, name: "Carlos Barros" });
    await insertLegacyBroadcastGroup(user.id, STATUS, "blocked");

    // /group/list falhou (rate limit) e devolve lista vazia; o grupo está lá sem nome.
    wuz.groupsList = [];
    wuz.groupInfos.set(UNNAMED_GROUP, {
      jid: UNNAMED_GROUP,
      name: "",
      participants: [
        { phoneJid: "200000000000001@lid", displayName: null },
        { phoneJid: "5511900000002@s.whatsapp.net", displayName: null },
        { phoneJid: "5511900000001@s.whatsapp.net", displayName: null },
        { phoneJid: "5511900000003@s.whatsapp.net", displayName: null },
        { phoneJid: "5511900000004@s.whatsapp.net", displayName: null },
      ],
    });
    await store.syncGroupNames(user.id, "tok", true);
    expect(wuz.groupInfoCalls).toEqual([UNNAMED_GROUP]);
    expect((await store.getChat(user.id, UNNAMED_GROUP))?.name).toBe("Alberto Andrade, André Martins Exemplo e Carlos Barros");

    // Já nomeado: não consulta /group/info de novo e Status legado não conta como grupo sem nome.
    await store.syncGroupNames(user.id, "tok", true);
    expect(wuz.groupInfoCalls).toHaveLength(1);
  });

  it("usa o assunto do /group/info quando existe e limita novas tentativas por grupo", async () => {
    const user = await seedConnected("grupo-info-assunto@example.com");
    await store.upsertChat(user.id, { jid: UNNAMED_GROUP, isGroup: true });
    wuz.groupsList = [];
    await store.syncGroupNames(user.id, "tok", true);
    expect(wuz.groupInfoCalls).toHaveLength(1);
    expect((await store.getChat(user.id, UNNAMED_GROUP))?.name).toBeNull();
    // Sem nome ainda, mas dentro da janela de espera: não repete a consulta.
    wuz.groupInfos.set(UNNAMED_GROUP, { jid: UNNAMED_GROUP, name: "Churrasco do Bairro", participants: [] });
    await store.syncGroupNames(user.id, "tok", true);
    expect(wuz.groupInfoCalls).toHaveLength(1);

    // Passada a janela de espera, consulta de novo e grava o assunto.
    const attempts = (store as unknown as { groupInfoAttemptedAt: Map<string, number> }).groupInfoAttemptedAt;
    for (const key of attempts.keys()) attempts.set(key, 0);
    await store.syncGroupNames(user.id, "tok", true);
    expect(wuz.groupInfoCalls).toHaveLength(2);
    expect((await store.getChat(user.id, UNNAMED_GROUP))?.name).toBe("Churrasco do Bairro");
  });

  it("grupo sem nome e sem participantes conhecidos aparece como 'Grupo sem nome'", () => {
    expect(chatDisplayLabel({ name: null, jid: UNNAMED_GROUP, is_group: true })).toBe("Grupo sem nome");
    expect(chatDisplayLabel({ name: "", jid: UNNAMED_GROUP, is_group: true })).toBe("Grupo sem nome");
  });
});
