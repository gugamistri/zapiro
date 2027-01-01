import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig, type RetentionHours } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseHistorySyncEvent } from "../src/events.js";
import { MCP_INSTRUCTIONS } from "../src/mcp.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { MCP_TOOL_NAMES } from "../src/mcp.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { createWuzapiClient } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
  server: Server;
  base: string;
}
let ctx: Ctx;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const config = loadConfig({ NODE_ENV: "test", PUBLIC_BASE_URL: base, MESSAGE_ENCRYPTION_KEY: "a".repeat(64), TRANSCRIBE_PROVIDER: "none" });
  const store = new Store(db, config, wuz, createTranscriber(config), cache);
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, cache, server, base };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function seedConnected(email: string, retention?: RetentionHours) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo-" + user.id)]);
  if (retention) await ctx.store.setRetention(user.id, retention);
  return user;
}

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

interface MsgOpts {
  fromMe?: boolean;
  participant?: string;
  pushName?: string;
  content?: Record<string, unknown>;
  remoteJID?: string;
  ts?: number | string;
}

function hmsg(id: string, chat: string, opts: MsgOpts = {}) {
  return {
    message: {
      key: { remoteJID: opts.remoteJID ?? chat, fromMe: opts.fromMe ?? false, ID: id, ...(opts.participant ? { participant: opts.participant } : {}) },
      messageTimestamp: opts.ts ?? secsAgo(1),
      pushName: opts.pushName,
      message: opts.content ?? { conversation: "olá " + id },
    },
  };
}

function sync(conversations: unknown[], extra: Record<string, unknown> = {}) {
  return { Data: { syncType: 3, conversations, ...extra } };
}

async function postWebhook(userId: string, body: unknown) {
  return fetch(ctx.base + "/webhooks/wuzapi?secret=" + encodeURIComponent("segredo-" + userId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** O webhook responde 200 antes de importar o HistorySync (em segundo plano); espera a fila da conta esvaziar. */
async function settleHistory(userId: string): Promise<void> {
  await ctx.store.withUserQueue(userId, async () => undefined);
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 2000);
  return entries.map((e) => e.waId).sort();
}

const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

describe("parser do HistorySync", () => {
  it("lê texto, extendedText, legendas, fromMe, grupo e ignora status, protocolo, reação e vazias", () => {
    const event = sync([
      { ID: LIA, name: "Lia", messages: [
        hmsg("t1", LIA, { pushName: "Lia" }),
        hmsg("t2", LIA, { fromMe: true, content: { extendedTextMessage: { text: "resposta minha" } } }),
        hmsg("t3", LIA, { content: { imageMessage: { caption: "legenda foto", jpegThumbnail: "AAAA" } } }),
        hmsg("t4", LIA, { content: { videoMessage: { caption: "legenda vídeo" } } }),
        hmsg("t5", LIA, { content: { documentMessage: { fileName: "contrato.pdf" } } }),
        hmsg("t6", LIA, { content: { audioMessage: { ptt: true, mediaKey: "k" } } }),
        hmsg("t7", LIA, { content: { ephemeralMessage: { message: { conversation: "efêmera" } } } }),
        hmsg("p1", LIA, { content: { protocolMessage: { type: 0 } } }),
        hmsg("r1", LIA, { content: { reactionMessage: { text: "👍" } } }),
        hmsg("e1", LIA, { content: {} }),
        { message: { key: { remoteJID: LIA, ID: "stub" }, messageTimestamp: secsAgo(1), messageStubType: 1 } },
        "lixo",
      ] },
      { ID: GROUP, name: "Família", messages: [
        hmsg("g1", GROUP, { participant: BOB, pushName: "Bob" }),
        hmsg("g2", GROUP, { fromMe: true, participant: "5511999999999@s.whatsapp.net" }),
      ] },
      { ID: "status@broadcast", messages: [hmsg("s1", "status@broadcast")] },
      { ID: "123@newsletter", messages: [hmsg("n1", "123@newsletter")] },
    ]);
    const parsed = parseHistorySyncEvent(event);
    const byId = new Map(parsed.messages.map((m) => [m.waId, m]));
    expect([...byId.keys()].sort()).toEqual(["g1", "g2", "t1", "t2", "t3", "t4", "t5", "t6", "t7"]);
    expect(byId.get("t2")).toMatchObject({ fromMe: true, text: "resposta minha", kind: "text" });
    expect(byId.get("t3")).toMatchObject({
      kind: "image",
      text: "[imagem — o Zapiro não consegue ler; legenda: legenda foto]",
    });
    expect(byId.get("t4")).toMatchObject({
      kind: "video",
      text: "[vídeo — o Zapiro não consegue ler; legenda: legenda vídeo]",
    });
    expect(byId.get("t5")).toMatchObject({
      kind: "document",
      text: "[documento — o Zapiro não consegue ler; arquivo: contrato.pdf]",
    });
    expect(byId.get("t6")).toMatchObject({ kind: "audio", text: "[áudio — o Zapiro não consegue ler]" });
    expect(byId.get("t7")?.text).toBe("efêmera");
    expect(byId.get("g1")).toMatchObject({ isGroup: true, chatJid: GROUP, senderJid: BOB, chatName: "Família" });
    expect(byId.get("g2")).toMatchObject({ isGroup: true, chatJid: GROUP, fromMe: true });
    expect(byId.get("t1")?.chatName).toBe("Lia");
    expect(JSON.stringify(parsed)).not.toContain("AAAA");
  });

  it("aceita variações de caixa, timestamps em ms/string, @lid com pnJID e embrulho jsonData do webhook", () => {
    const now = Date.now();
    const event = { data: { conversations: [
      { id: "99887766@lid", pnJID: LIA, displayName: "Lia", Messages: [
        { Message: { Key: { RemoteJID: "99887766@lid", FromMe: false, ID: "lid1" }, MessageTimestamp: String(now - HOUR), Message: { Conversation: "via lid" } } },
        { Message: { Key: { RemoteJID: LIA, ID: "ms1" }, MessageTimestamp: now - 2 * HOUR, Message: { conversation: "ms" } } },
      ] },
    ] } };
    const parsed = parseHistorySyncEvent(event, now);
    expect(parsed.messages.map((m) => m.chatJid)).toEqual([LIA, LIA]);
    expect(parsed.messages[0]!.sentAt.getTime()).toBe(now - HOUR);
  });

  it("descarta mensagens sem timestamp ou com timestamp muito no futuro", () => {
    const now = Date.now();
    const parsed = parseHistorySyncEvent(sync([{ ID: LIA, messages: [
      { message: { key: { remoteJID: LIA, ID: "no-ts" }, message: { conversation: "x" } } },
      hmsg("future", LIA, { ts: Math.floor((now + 3 * HOUR) / 1000) }),
      hmsg("ok", LIA),
    ] }]), now);
    expect(parsed.messages.map((m) => m.waId)).toEqual(["ok"]);
  });
});

describe("ingestão do HistorySync", () => {
  it.each([1, 6, 24, 72, 120, 168] as RetentionHours[])("respeita a retenção de %ih e expira em sentAt + retenção", async (hours) => {
    const user = await seedConnected("ret" + hours + "@example.com", hours);
    const now = Date.now();
    const insideAgo = hours - 0.5;
    const event = sync([{ ID: LIA, messages: [
      hmsg("inside", LIA, { ts: secsAgo(insideAgo, now) }),
      hmsg("outside", LIA, { ts: secsAgo(hours + 1, now) }),
      hmsg("ancient", LIA, { ts: secsAgo(24 * 10, now) }),
    ] }]);
    const result = await ctx.store.ingestHistorySyncEvent(user.id, event, now);
    expect(result.skippedOld).toBe(2);
    expect(await cachedIds(user.id, LIA)).toEqual(["inside"]);
    const entry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "inside");
    const sentAtMs = secsAgo(insideAgo, now) * 1000;
    expect(entry?.expiresAtMs).toBe(sentAtMs + hours * HOUR);
    // Nunca ganha uma retenção "nova" contada a partir da importação.
    expect(entry!.expiresAtMs).toBeLessThan(now + hours * HOUR);
  });

  it("conversa só com mensagens antigas não é registrada", async () => {
    const user = await seedConnected("old@example.com", 24);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: BOB, messages: [hmsg("old", BOB, { ts: secsAgo(72) })] }]));
    expect(await ctx.store.getChat(user.id, BOB)).toBeNull();
  });

  it("respeita conversas bloqueadas e grupos novos em só leitura, registrando a conversa", async () => {
    const user = await seedConnected("blocked@example.com");
    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia1", LIA, { pushName: "Lia" })] },
      { ID: BOB, messages: [hmsg("bob1", BOB)] },
      { ID: GROUP, name: "Família", messages: [hmsg("g1", GROUP, { participant: BOB })] },
    ]));
    expect(await cachedIds(user.id, LIA)).toEqual(["lia1"]);
    expect(await cachedIds(user.id, BOB)).toEqual([]);
    expect(await cachedIds(user.id, GROUP)).toEqual(["g1"]);
    expect((await ctx.store.getChat(user.id, GROUP))?.name).toBe("Família");
    expect((await ctx.store.getChat(user.id, GROUP))?.permission).toBe("read");
    expect((await ctx.store.getChat(user.id, BOB))?.permission).toBe("blocked");
  });

  it("no modo allowlist, conversa individual e grupo novos nascem legíveis (igual ao ao vivo)", async () => {
    const user = await seedConnected("allow@example.com");
    await ctx.store.setPermissionMode(user.id, "allowlist");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia1", LIA)] },
      { ID: GROUP, messages: [hmsg("g1", GROUP, { participant: BOB })] },
    ]));
    expect(await cachedIds(user.id, LIA)).toEqual(["lia1"]);
    expect(await cachedIds(user.id, GROUP)).toEqual(["g1"]);
    expect((await ctx.store.getChat(user.id, GROUP))?.permission).toBe("read");
  });

  it("deduplica por waId entre HistorySync e mensagem ao vivo, sem renovar a expiração", async () => {
    const user = await seedConnected("dedupe@example.com");
    const sentAt = new Date(Date.now() - 2 * HOUR);
    await ctx.store.ingestParsed(user.id, {
      waId: "same", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "text", text: "ao vivo", sentAt, media: null,
    });
    const before = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "same");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [
      hmsg("same", LIA, { ts: Math.floor(sentAt.getTime() / 1000), content: { conversation: "histórico" } }),
      hmsg("same", LIA, { ts: Math.floor(sentAt.getTime() / 1000) }),
      hmsg("new", LIA),
    ] }]));
    expect(await cachedIds(user.id, LIA)).toEqual(["new", "same"]);
    const after = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "same");
    expect(after?.expiresAtMs).toBe(before?.expiresAtMs);
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages.find((m) => m.id === "same")?.text).toBe("ao vivo");
  });

  it("respeita o limite de mensagens por conversa", async () => {
    const user = await seedConnected("cap@example.com");
    const cap = ctx.store.config.messageCachePerChatCap;
    const messages = Array.from({ length: cap + 10 }, (_, i) => hmsg("m" + i, LIA, { ts: Math.floor((Date.now() - (cap + 10 - i) * 1000) / 1000) }));
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages }]));
    expect((await cachedIds(user.id, LIA)).length).toBe(cap);
  });

  it("escala o cap na ingestão: 72h guarda 600 e descarta o 601; 24h continua em 200", async () => {
    const now = Date.now();
    const messages = Array.from({ length: 601 }, (_, i) =>
      hmsg("m" + i, LIA, { ts: Math.floor((now - (601 - i) * 1000) / 1000) }),
    );
    const user72 = await ctx.store.ensureUser("cap72@example.com");
    await ctx.store.setRetention(user72.id, 72);
    await ctx.store.ingestHistorySyncEvent(user72.id, sync([{ ID: LIA, messages }]), now);
    const ids72 = await cachedIds(user72.id, LIA);
    expect(ids72).toHaveLength(600);
    expect(ids72).not.toContain("m0");
    expect(ids72).toContain("m600");

    const user24 = await ctx.store.ensureUser("cap24@example.com");
    await ctx.store.setRetention(user24.id, 24);
    await ctx.store.ingestHistorySyncEvent(user24.id, sync([{ ID: LIA, messages }]), now);
    const ids24 = await cachedIds(user24.id, LIA);
    expect(ids24).toHaveLength(200);
    expect(ids24).not.toContain("m0");
    expect(ids24).toContain("m600");
  });

  it("reduzir a retenção apara o excedente por conversa e impede o HistorySync de trazer de volta", async () => {
    const now = Date.now();
    const total = 205;
    const user = await seedConnected("trim@example.com", 168);
    const messages = Array.from({ length: total }, (_, i) =>
      hmsg("t" + i, LIA, { ts: Math.floor((now - (total - i) * 1000) / 1000) }),
    );
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages }]), now);
    expect(await cachedIds(user.id, LIA)).toHaveLength(total);

    const removed = await ctx.store.setRetention(user.id, 24);
    expect(removed).toBe(total - 200);
    const left = await cachedIds(user.id, LIA);
    expect(left).toHaveLength(200);
    for (let i = 0; i < total - 200; i += 1) expect(left).not.toContain("t" + i);
    expect(left).toContain("t5");
    expect(left).toContain("t204");

    // Lote atrasado/reenviado não restaura as mensagens removidas pelo novo cap.
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages }]), now);
    const after = await cachedIds(user.id, LIA);
    expect(after).toHaveLength(200);
    expect(after).not.toContain("t0");
    expect(after).not.toContain("t4");
  });

  it("reduzir a retenção respeita o cap extra de conversas sob demanda", async () => {
    const now = Date.now();
    const total = 205;
    const user = await seedConnected("trim-ondemand@example.com", 168);
    const messages = Array.from({ length: total }, (_, i) =>
      hmsg("o" + i, LIA, { ts: Math.floor((now - (total - i) * 1000) / 1000) }),
    );
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages }]), now);
    const onDemand = (ctx.store as unknown as { onDemandChats: Map<string, Map<string, number>> }).onDemandChats;
    onDemand.set(user.id, new Map([[ctx.store.jidHash(LIA), now + HOUR]]));

    expect(await ctx.store.setRetention(user.id, 24)).toBe(0);
    expect(await cachedIds(user.id, LIA)).toHaveLength(total);
  });

  it("cachedCount e list_chats refletem o cap escalado (250 mensagens com 72h)", async () => {
    const user = await seedConnected("count72@example.com", 72);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const now = Date.now();
    const messages = Array.from({ length: 250 }, (_, i) =>
      hmsg("c" + i, LIA, { ts: Math.floor((now - (250 - i) * 1000) / 1000) }),
    );
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages }]), now);
    expect(await ctx.store.cachedCount(user.id, LIA)).toBe(250);
    const token = await oauthToken("count72@example.com");
    const listed = await mcp(token, "tools/call", { name: "list_chats", arguments: {} });
    const body = JSON.parse(listed.result.content[0].text);
    expect(body).toMatchObject({ retention_hours: 72, max_retention_hours: 168 });
    expect(body.chats.find((chat: { chat_id: string }) => chat.chat_id === LIA)?.unread_or_cached_count).toBe(250);
  });

  it("não faz last_message_at regredir com lotes fora de ordem", async () => {
    const user = await seedConnected("order@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("recent", LIA, { ts: secsAgo(1) })] }]));
    const first = new Date((await ctx.store.getChat(user.id, LIA))!.last_message_at as string).getTime();
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("older", LIA, { ts: secsAgo(5) })] }]));
    const second = new Date((await ctx.store.getChat(user.id, LIA))!.last_message_at as string).getTime();
    expect(second).toBe(first);
  });

  it("webhook HistorySync (inclusive jsonData) alimenta list_chats, get_messages e search_messages na hora", async () => {
    const user = await seedConnected("webhook@example.com");
    const payload = { type: "HistorySync", event: sync([
      { ID: LIA, name: "Lia", messages: [hmsg("w1", LIA, { content: { conversation: "endereço: rua das flores 123" }, pushName: "Lia" })] },
    ]) };
    const res = await postWebhook(user.id, payload);
    expect(res.status).toBe(200);
    const res2 = await postWebhook(user.id, { jsonData: JSON.stringify({ type: "HistorySync", event: sync([
      { ID: BOB, messages: [hmsg("w2", BOB, { pushName: "Bob" })] },
    ]) }) });
    expect(res2.status).toBe(200);
    await settleHistory(user.id);

    const chats = (await ctx.store.readableChats(user.id)).map((c) => c.jid).sort();
    expect(chats).toEqual([LIA, BOB].sort());
    expect((await ctx.store.listMessages(user.id, LIA, 10, false)).map((m) => m.id)).toEqual(["w1"]);
    expect((await ctx.store.searchMessages(user.id, "flores", 10)).map((m) => m.id)).toEqual(["w1"]);
    expect(await ctx.store.cachedCount(user.id, BOB)).toBe(1);

    // Nada de mensagem em disco.
    const tables = await ctx.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()");
    let dump = "";
    for (const { table_name } of tables.rows) dump += JSON.stringify((await ctx.db.query('SELECT * FROM "' + table_name + '"')).rows);
    expect(dump).not.toContain("flores");
  });

  it("webhook com lote malformado responde 200", async () => {
    const user = await seedConnected("bad@example.com");
    const res = await postWebhook(user.id, { type: "HistorySync", event: { Data: { conversations: [null, 3, { ID: LIA, messages: "x" }] } } });
    expect(res.status).toBe(200);
  });
});

describe("HistorySync: identificadores @lid e telefone da mesma pessoa", () => {
  const LID = "998877665544@lid";

  it("usa phoneNumberToLidMappings para gravar a conversa @lid sob o telefone", async () => {
    const user = await seedConnected("lidmap@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync(
      [{ ID: LID, messages: [hmsg("l1", LID, { pushName: "Lia" })] }],
      { phoneNumberToLidMappings: [{ pnJID: LIA, lidJID: LID }] },
    ));
    expect(await cachedIds(user.id, LIA)).toEqual(["l1"]);
    expect(await cachedIds(user.id, LID)).toEqual([]);
  });

  it("não guarda histórico @lid quando o telefone da mesma pessoa está bloqueado (via mapeamento)", async () => {
    const user = await seedConnected("lidblock@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    await ctx.store.setChatPermission(user.id, LIA, "blocked");
    await ctx.store.ingestHistorySyncEvent(user.id, sync(
      [{ ID: LID, messages: [hmsg("l1", LID)] }],
      { phoneNumberToLidMappings: [{ pnJID: LIA, lidJID: LID }] },
    ));
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    expect(await cachedIds(user.id, LID)).toEqual([]);
  });

  it("não guarda histórico do telefone quando a conversa @lid da mesma pessoa está bloqueada (via pnJID/lidJID)", async () => {
    const user = await seedConnected("lidblock2@example.com");
    await ctx.store.upsertChat(user.id, { jid: LID, isGroup: false });
    await ctx.store.setChatPermission(user.id, LID, "blocked");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, lidJID: LID, messages: [hmsg("p1", LIA)] },
    ]));
    expect(await cachedIds(user.id, LIA)).toEqual([]);
  });

  it("ignora mensagens revogadas (stub REVOKE) e lotes INITIAL_STATUS_V3 numéricos", async () => {
    const user = await seedConnected("revoke@example.com");
    const revoked = hmsg("rv", LIA) as { message: Record<string, unknown> };
    revoked.message.messageStubType = 1;
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [revoked, hmsg("ok", LIA)] }]));
    expect(await cachedIds(user.id, LIA)).toEqual(["ok"]);
    await ctx.store.ingestHistorySyncEvent(user.id, { Data: { syncType: 1, conversations: [{ ID: BOB, messages: [hmsg("st", BOB)] }] } });
    expect(await cachedIds(user.id, BOB)).toEqual([]);
  });

  it("mantém o nome da conversa do HistorySync e resolve o remetente pela agenda salva", async () => {
    const user = await seedConnected("names@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, name: "Lia Agenda", messages: [hmsg("n1", LIA, { pushName: "Li" })] }]));
    expect((await ctx.store.getChat(user.id, LIA))?.name).toBe("Lia Agenda");
    // O nome salvo da conversa 1:1 tem prioridade de agenda sobre o PushName da mensagem.
    expect((await ctx.store.listMessages(user.id, LIA, 5, false))[0]?.from).toBe("Lia Agenda");
  });

  it("search_messages encontra mensagens além das 500 mais recentes da conta", async () => {
    const user = await seedConnected("search@example.com");
    const base = Date.now();
    const conversations = [];
    let n = 0;
    for (let c = 0; c < 4; c += 1) {
      const chat = "551193333000" + c + "@s.whatsapp.net";
      const messages = [];
      for (let i = 0; i < 150; i += 1) {
        n += 1;
        messages.push(hmsg("s" + n, chat, { ts: Math.floor((base - n * 1000) / 1000), content: { conversation: n === 590 ? "agulha rara" : "comum " + n } }));
      }
      conversations.push({ ID: chat, messages });
    }
    await ctx.store.ingestHistorySyncEvent(user.id, sync(conversations));
    expect((await ctx.store.searchMessages(user.id, "agulha rara", 10)).map((h) => h.id)).toEqual(["s590"]);
  });
});

describe("WuzAPI: HistorySync assinado sem gravar histórico em disco", () => {
  it("createUser mantém history=0 e connect assina HistorySync", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ success: true, data: { id: "42" } }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    await client.createUser({ name: "wa-x", token: "t", webhook: "http://app:3000/webhooks/wuzapi", events: "Message,HistorySync" });
    expect(calls.find((c) => c.url.endsWith("/admin/users"))?.body.history).toBe(0);
    await client.connect("t");
    expect(calls.find((c) => c.url.endsWith("/session/connect"))?.body.Subscribe).toContain("HistorySync");
  });

  it("pareamento cria o usuário WuzAPI já assinando HistorySync", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync("src/pairing.ts", "utf8")).toContain('events: "Message,Connected,Disconnected,LoggedOut,PushName,HistorySync"');
  });
});

// ---------------------------------------------------------------------------
// Clareza para o agente MCP
// ---------------------------------------------------------------------------

async function oauthToken(email: string): Promise<string> {
  const cookie = await testAuthCookie(email);
  const registered = await fetch(ctx.base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "teste", redirect_uris: ["http://localhost:9999/callback"], token_endpoint_auth_method: "none" }),
  });
  const client = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(ctx.base + "/oauth/authorize", {
    method: "POST",
    headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      decision: "allow",
      query: new URLSearchParams({
        response_type: "code", client_id: client.client_id, redirect_uri: "http://localhost:9999/callback",
        code_challenge: challenge, code_challenge_method: "S256", state: "xyz",
        scope: "mcp whatsapp.read whatsapp.send", resource: ctx.base + "/mcp",
      }).toString(),
    }),
    redirect: "manual",
  });
  const code = new URL(authorize.headers.get("location")!).searchParams.get("code");
  const tokenResponse = await fetch(ctx.base + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: code ?? "", redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id, code_verifier: verifier, resource: ctx.base + "/mcp",
    }),
  });
  return ((await tokenResponse.json()) as { access_token: string }).access_token;
}

async function mcp(token: string, method: string, params?: unknown) {
  const response = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

describe("HistorySync: privacidade ao apagar cache e contas já existentes", () => {
  it("lote reenviado depois de \"apagar cache\" não traz as mensagens apagadas de volta", async () => {
    const user = await seedConnected("clear@example.com");
    const batch = sync([{ ID: LIA, messages: [hmsg("c1", LIA), hmsg("c2", LIA)] }]);
    await ctx.store.ingestHistorySyncEvent(user.id, batch);
    expect(await cachedIds(user.id, LIA)).toEqual(["c1", "c2"]);
    await ctx.store.clearMessageCache(user.id);
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    await ctx.store.ingestHistorySyncEvent(user.id, batch);
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    // Mensagens novas do mesmo contato continuam entrando.
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("c3", LIA)] }]));
    expect(await cachedIds(user.id, LIA)).toEqual(["c3"]);
  });

  it("lote reenviado depois de reduzir a retenção não traz de volta mensagens fora da nova janela", async () => {
    const user = await seedConnected("retime@example.com", 24);
    const batch = sync([{ ID: LIA, messages: [hmsg("r1", LIA, { ts: secsAgo(10) }), hmsg("r2", LIA, { ts: secsAgo(0.5) })] }]);
    await ctx.store.ingestHistorySyncEvent(user.id, batch);
    expect(await cachedIds(user.id, LIA)).toEqual(["r1", "r2"]);
    await ctx.store.setRetention(user.id, 1);
    expect(await cachedIds(user.id, LIA)).toEqual(["r2"]);
    await ctx.store.setRetention(user.id, 24);
    await ctx.store.ingestHistorySyncEvent(user.id, batch);
    expect(await cachedIds(user.id, LIA)).toEqual(["r2"]);
  });

  it("retenção de 7 dias mantém âncora e marcadores de apagadas por 168h", async () => {
    const now = Date.now();
    const user = await seedConnected("seven-ttl@example.com", 168);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("week-1", LIA, { ts: secsAgo(100, now) })] }]),
      now,
    );
    const entry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "week-1");
    expect(entry?.expiresAtMs).toBe(secsAgo(100, now) * 1000 + 168 * HOUR);
    const anchors = (ctx.cache as unknown as { anchors: Map<string, { expiresAtMs: number }> }).anchors;
    const anchor = anchors.get(`wamcp:anc:${user.id}:${ctx.store.jidHash(LIA)}`);
    expect(anchor?.expiresAtMs).toBeGreaterThanOrEqual(now + 168 * HOUR - 5000);
    expect(anchor?.expiresAtMs).toBeLessThanOrEqual(now + 168 * HOUR + 5000);

    await ctx.store.clearMessageCache(user.id);
    const erased = (ctx.store as unknown as { erasedMessages: Map<string, Map<string, number>> }).erasedMessages.get(user.id);
    const until = [...(erased?.values() ?? [])][0];
    expect(until).toBeDefined();
    expect(until!).toBeGreaterThanOrEqual(now + 168 * HOUR - 5000);
    expect(until!).toBeLessThanOrEqual(now + 168 * HOUR + 5000);
  });

  it("marcador de mensagem apagada continua válido por 168h mesmo com retenção de 1h", async () => {
    const now = Date.now();
    const user = await seedConnected("one-hour-erased@example.com", 1);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("short-1", LIA, { ts: secsAgo(0.2, now) })] }]),
      now,
    );
    await ctx.store.clearMessageCache(user.id);
    const erased = (ctx.store as unknown as { erasedMessages: Map<string, Map<string, number>> }).erasedMessages.get(user.id);
    const until = [...(erased?.values() ?? [])][0];
    expect(until).toBeDefined();
    expect(until!).toBeGreaterThanOrEqual(now + 168 * HOUR - 5000);
    expect(until!).toBeLessThanOrEqual(now + 168 * HOUR + 5000);
  });

  it("estado de lacuna também segue a retenção de 168h", async () => {
    const now = Date.now();
    const user = await seedConnected("seven-gap@example.com", 168);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("anchor", LIA, { ts: secsAgo(2, now) })] }]),
      now,
    );
    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(
        user.id,
        sync([{ ID: LIA, messages: [hmsg("old", LIA, { ts: secsAgo(20, now) })] }], { syncType: "ON_DEMAND" }),
        now,
      );
    };
    const result = await ctx.store.syncChatHistory(user.id, LIA, 50, 1000);
    expect(result.status).toBe("synced");
    expect(result.status === "synced" ? result.gapDetected : false).toBe(true);
    const gaps = (ctx.store as unknown as { gapAnchors: Map<string, Map<string, { expiresAtMs: number }>> }).gapAnchors.get(user.id);
    const state = gaps ? [...gaps.values()][0] : undefined;
    expect(state?.expiresAtMs).toBeGreaterThanOrEqual(now + 168 * HOUR - 5000);
    expect(state?.expiresAtMs).toBeLessThanOrEqual(now + 168 * HOUR + 5000);
  });

  it("webhook aceita lote HistorySync acima de 15mb (até 64mb)", async () => {
    const user = await seedConnected("big@example.com");
    const payload = { type: "HistorySync", event: sync([{ ID: LIA, messages: [hmsg("b1", LIA)] }]), padding: "x".repeat(17 * 1024 * 1024) };
    const res = await postWebhook(user.id, payload);
    expect(res.status).toBe(200);
    await settleHistory(user.id);
    expect(await cachedIds(user.id, LIA)).toEqual(["b1"]);
  });

  it("conta já existente passa a assinar HistorySync sem trocar a URL do webhook", async () => {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url: String(url), method, body: init?.body ? JSON.parse(String(init.body)) : {} });
      if (method === "GET") {
        return new Response(JSON.stringify({ success: true, data: { webhook: "http://app:3000/webhooks/wuzapi?secret=s", subscribe: ["Message", "Connected"] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    expect(await client.ensureHistorySyncSubscription("t")).toBe(true);
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.body).toEqual({ webhook: "http://app:3000/webhooks/wuzapi?secret=s", events: ["Message", "Connected", "HistorySync"], active: true });
  });

  it("conta que já assina HistorySync ou All não é alterada", async () => {
    for (const subscribe of [["Message", "HistorySync"], ["All"]]) {
      const methods: string[] = [];
      const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        methods.push(init?.method ?? "GET");
        return new Response(JSON.stringify({ success: true, data: { webhook: "http://app:3000/webhooks/wuzapi?secret=s", subscribe } }), { status: 200 });
      }) as typeof fetch;
      const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
      expect(await client.ensureHistorySyncSubscription("t")).toBe(false);
      expect(methods).toEqual(["GET"]);
    }
  });
});

describe("limite de 7 dias explícito para o agente", () => {
  it("MCP_INSTRUCTIONS e descrições das tools explicam a janela máxima de 7 dias (168h)", async () => {
    expect(MCP_INSTRUCTIONS).toMatch(/7 dias \(168 horas\)/);
    expect(MCP_INSTRUCTIONS).toMatch(/3 dias \(72h\)/);
    expect(MCP_INSTRUCTIONS).toMatch(/5 dias \(120h\)/);
    expect(MCP_INSTRUCTIONS).toMatch(/1, 6, 24, 72, 120 ou 168/);
    expect(MCP_INSTRUCTIONS).toMatch(/max_retention_hours \(168\)/);
    expect(MCP_INSTRUCTIONS).toMatch(/retention_hours/);
    const user = await seedConnected("instr@example.com");
    const token = await oauthToken(user.email);
    const init = await mcp(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.instructions).toMatch(/7 dias \(168 horas\)/);
    expect(init.result.instructions).toMatch(/3 dias \(72h\)/);
    expect(init.result.instructions).toMatch(/5 dias \(120h\)/);
    expect(init.result.instructions).toMatch(/max_retention_hours \(168\)/);
    const tools = (await mcp(token, "tools/list")).result.tools as Array<{ name: string; description: string }>;
    expect(tools).toHaveLength(MCP_TOOL_NAMES.length);
    for (const name of ["get_messages", "search_messages", "list_chats", "sync_chat_history"]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.description).toMatch(/7 dias\/168h/);
      expect(tool.description).toMatch(/3 dias\/72h/);
      expect(tool.description).toMatch(/5 dias\/120h/);
      expect(tool.description).toContain("retention_hours");
    }
    expect(MCP_INSTRUCTIONS).not.toMatch(/\bRAM\b/);
    expect(init.result.instructions).not.toMatch(/\bRAM\b/);
    for (const tool of tools) {
      expect(tool.description).not.toMatch(/\bRAM\b/);
    }
  });

  it.each([1, 6, 24, 72, 120, 168] as RetentionHours[])("get_messages e search_messages devolvem retention_hours=%i e max_retention_hours=168", async (hours) => {
    const user = await seedConnected("meta" + hours + "@example.com", hours);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("m1", LIA, { ts: secsAgo(0.2), content: { conversation: "combinado amanhã" } })] }]));
    const token = await oauthToken(user.email);
    const got = await mcp(token, "tools/call", { name: "get_messages", arguments: { chat_id: LIA } });
    const gotBody = JSON.parse(got.result.content[0].text);
    expect(gotBody).toMatchObject({ chat_id: LIA, retention_hours: hours, max_retention_hours: 168 });
    expect(gotBody.messages.map((m: { id: string }) => m.id)).toEqual(["m1"]);
    const found = await mcp(token, "tools/call", { name: "search_messages", arguments: { query: "combinado" } });
    const foundBody = JSON.parse(found.result.content[0].text);
    expect(foundBody).toMatchObject({ query: "combinado", retention_hours: hours, max_retention_hours: 168 });
    expect(foundBody.hits).toHaveLength(1);
    const listed = await mcp(token, "tools/call", { name: "list_chats", arguments: {} });
    expect(JSON.parse(listed.result.content[0].text)).toMatchObject({ retention_hours: hours, max_retention_hours: 168 });
  });
});
