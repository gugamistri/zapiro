import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { createWuzapiClient } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const MINUTE = 60_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const GROUP_OLD = "120363000000000002@g.us";
const OWNER_PHONE = "5511999999999";
const OWNER_PHONE_JID = `${OWNER_PHONE}@s.whatsapp.net`;

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
  server: Server;
  base: string;
  userId: string;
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
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, wuz, createTranscriber(config), cache);
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const user = await store.ensureUser("fetch-anchor@example.com");
  await startPhonePairing(store, config, user.id, OWNER_PHONE);
  await db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  ctx = { db, store, wuz, cache, server, base, userId: user.id };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

function parsedMessage(
  waId: string,
  chatJid: string,
  text: string,
  sentAt: Date,
  opts: { fromMe?: boolean; senderJid?: string; isGroup?: boolean; altChatJid?: string | null; senderAltJid?: string | null } = {},
) {
  return {
    waId,
    chatJid,
    senderJid: opts.senderJid ?? chatJid,
    senderAltJid: opts.senderAltJid ?? null,
    senderName: "Nome",
    fromMe: opts.fromMe ?? false,
    isGroup: opts.isGroup ?? chatJid.endsWith("@g.us"),
    kind: "text" as const,
    text,
    sentAt,
    media: null,
    ...(opts.altChatJid ? { altChatJid: opts.altChatJid } : {}),
  };
}

function liveEvent(
  id: string,
  chat: string,
  opts: {
    text?: string;
    timestamp?: Date;
    sender?: string;
    fromMe?: boolean;
    isGroup?: boolean;
    unavailableRequestID?: string;
    unavailableRequestIdLower?: string;
  } = {},
) {
  return {
    Info: {
      ID: id,
      Chat: chat,
      Sender: opts.sender ?? chat,
      IsGroup: opts.isGroup ?? chat.endsWith("@g.us"),
      IsFromMe: opts.fromMe ?? false,
      PushName: "Nome",
      Timestamp: (opts.timestamp ?? new Date()).toISOString(),
    },
    Message: { conversation: opts.text ?? "texto " + id },
    ...(opts.unavailableRequestID ? { UnavailableRequestID: opts.unavailableRequestID } : {}),
    ...(opts.unavailableRequestIdLower ? { unavailableRequestID: opts.unavailableRequestIdLower } : {}),
  };
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 500);
  return entries.map((entry) => entry.waId).sort();
}

async function oauthToken(email: string): Promise<string> {
  const cookie = await testAuthCookie(email);
  const registered = await fetch(ctx.base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "teste",
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
    }),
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
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: "http://localhost:9999/callback",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "xyz",
        scope: "mcp whatsapp.read whatsapp.send",
        resource: ctx.base + "/mcp",
      }).toString(),
    }),
    redirect: "manual",
  });
  const code = new URL(authorize.headers.get("location")!).searchParams.get("code");
  const tokenResponse = await fetch(ctx.base + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: ctx.base + "/mcp",
    }),
  });
  return ((await tokenResponse.json()) as { access_token: string }).access_token;
}

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return JSON.parse(payload.result.content[0]!.text) as Record<string, unknown>;
}

describe("pedido de mensagem indisponível pelo id", () => {
  it("cliente WuzAPI envia POST /chat/request-unavailable-message e devolve data.request_id", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ success: true, data: { request_id: "req-123" } }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    const requestId = await client.requestUnavailableMessage("tok", { chat: LIA, sender: LIA, id: "ABC" });
    expect(requestId).toBe("req-123");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(new URL(calls[0]!.url).pathname).toBe("/chat/request-unavailable-message");
    expect(calls[0]!.body).toEqual({ chat: LIA, sender: LIA, id: "ABC" });
  });

  it("(a) sync_chat_history com âncora persistida sem conteúdo pede a mensagem ao celular e mantém o histórico normal", async () => {
    const sentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("anchor-sem-conteudo", LIA, "conteúdo antigo", sentAt));
    expect(await cachedIds(ctx.userId, LIA)).toEqual([]);
    expect(await ctx.store.findRecentSyncAnchor(ctx.userId, LIA)).toMatchObject({
      waId: "anchor-sem-conteudo",
      source: "anchor",
    });

    const result = await ctx.store.syncChatHistory(ctx.userId, LIA, 25, 20);
    if (result.status !== "pending" && result.status !== "synced") throw new Error("resultado inesperado");
    expect(ctx.wuz.historyRequests).toHaveLength(1);
    expect(ctx.wuz.historyRequests[0]).toMatchObject({
      chatJid: LIA,
      count: 25,
      oldestMsgId: "anchor-sem-conteudo",
      oldestMsgFromMe: false,
      oldestMsgTimestampMs: sentAt.getTime(),
    });
    expect(ctx.wuz.unavailableRequests).toHaveLength(1);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({
      chat: LIA,
      sender: LIA,
      id: "anchor-sem-conteudo",
    });
    expect(result).toMatchObject({ latestMessageRequested: true });
    expect(result.note).toContain("A mensagem mais recente desta conversa foi pedida ao celular");
    expect(result.note).toContain("chame get_messages novamente em instantes");
  });

  it("(b) resposta com UnavailableRequestID além da retenção é gravada criptografada por ~1h e aparece nas mensagens", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("anchor-recuperada", LIA, "antigo", oldSentAt));
    expect(await cachedIds(ctx.userId, LIA)).toEqual([]);

    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(ctx.userId, { Data: { syncType: "ON_DEMAND", conversations: [] } });
    };
    ctx.wuz.onUnavailableRequest = (_input, requestId) => {
      setTimeout(() => {
        void ctx.store.ingestWebhookEvent(
          ctx.userId,
          liveEvent("anchor-recuperada", LIA, {
            text: "conteúdo recuperado do celular",
            timestamp: oldSentAt,
            sender: LIA,
            unavailableRequestID: requestId,
          }),
        );
      }, 20);
    };
    const now = Date.now();
    const result = await ctx.store.syncChatHistory(ctx.userId, LIA, 10, 500);
    if (result.status !== "pending" && result.status !== "synced") throw new Error("resultado inesperado");
    expect(result).toMatchObject({ status: "synced", latestMessageRequested: true });
    expect(result.messages.map((message) => message.id)).toContain("anchor-recuperada");
    const entry = await ctx.cache.get(ctx.userId, ctx.store.jidHash(LIA), "anchor-recuperada");
    expect(entry).not.toBeNull();
    expect(entry!.expiresAtMs).toBeGreaterThanOrEqual(now + HOUR - 5000);
    expect(entry!.expiresAtMs).toBeLessThanOrEqual(Date.now() + HOUR + 2000);
    expect(entry!.payload).not.toContain("conteúdo recuperado");
    const listed = await ctx.store.listMessages(ctx.userId, LIA, 10, false);
    expect(listed.find((message) => message.id === "anchor-recuperada")?.text).toBe("conteúdo recuperado do celular");
  });

  it("(b2) aceita unavailableRequestID em minúsculo e também correlaciona por chat+id sem o campo", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("anchor-lower", LIA, "antigo", oldSentAt));
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(true);
    await ctx.store.ingestWebhookEvent(
      ctx.userId,
      liveEvent("anchor-lower", LIA, {
        text: "via minúsculo",
        timestamp: oldSentAt,
        unavailableRequestIdLower: "unavailable-1",
      }),
    );
    expect(await cachedIds(ctx.userId, LIA)).toContain("anchor-lower");

    const bobOld = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("anchor-sem-id", BOB, "antigo", bobOld));
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, BOB)).toBe(true);
    await ctx.store.ingestWebhookEvent(
      ctx.userId,
      liveEvent("anchor-sem-id", BOB, { text: "via chat e id", timestamp: bobOld }),
    );
    expect(await cachedIds(ctx.userId, BOB)).toContain("anchor-sem-id");
  });

  it("(c) mensagem além da retenção sem pedido pendente não é gravada", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestWebhookEvent(
      ctx.userId,
      liveEvent("nao-pedida-1", LIA, { text: "não deve ficar", timestamp: oldSentAt }),
    );
    await ctx.store.ingestWebhookEvent(
      ctx.userId,
      liveEvent("nao-pedida-2", LIA, {
        text: "também não deve ficar",
        timestamp: oldSentAt,
        unavailableRequestID: "request-desconhecido",
      }),
    );
    expect(await cachedIds(ctx.userId, LIA)).toEqual([]);
    expect(await ctx.cache.get(ctx.userId, ctx.store.jidHash(LIA), "nao-pedida-1")).toBeNull();
    expect(await ctx.cache.get(ctx.userId, ctx.store.jidHash(LIA), "nao-pedida-2")).toBeNull();
  });

  it("(d) conversa bloqueada entre o pedido e a chegada não grava a mensagem", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("anchor-bloqueada", LIA, "antigo", oldSentAt));
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(true);
    await ctx.store.setChatPermission(ctx.userId, LIA, "blocked");
    await ctx.store.ingestWebhookEvent(
      ctx.userId,
      liveEvent("anchor-bloqueada", LIA, {
        text: "não deve gravar depois do bloqueio",
        timestamp: oldSentAt,
        unavailableRequestID: "unavailable-1",
      }),
    );
    expect(await cachedIds(ctx.userId, LIA)).toEqual([]);
    expect(await ctx.cache.get(ctx.userId, ctx.store.jidHash(LIA), "anchor-bloqueada")).toBeNull();
  });

  it("(e) deduplica por id por 10 minutos e limita a 20 pedidos por hora", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("dedupe-1", LIA, "antigo", oldSentAt));
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(true);
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(false);
    expect(ctx.wuz.unavailableRequests).toHaveLength(1);

    for (let i = 0; i < 19; i += 1) {
      const jid = `551193333${String(i).padStart(4, "0")}@s.whatsapp.net`;
      await ctx.store.ingestParsed(ctx.userId, parsedMessage(`quota-${i}`, jid, "antigo", oldSentAt));
      expect(await ctx.store.requestLatestMissingMessage(ctx.userId, jid)).toBe(true);
    }
    expect(ctx.wuz.unavailableRequests).toHaveLength(20);

    const extraJid = "5511933339999@s.whatsapp.net";
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("quota-extra", extraJid, "antigo", oldSentAt));
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, extraJid)).toBe(false);
    expect(ctx.wuz.unavailableRequests).toHaveLength(20);
  });

  it("(f) grupo usa o participante guardado e pula grupo antigo sem remetente quando não é fromMe", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(
      ctx.userId,
      parsedMessage("grupo-participante", GROUP, "antigo", oldSentAt, { senderJid: BOB, isGroup: true }),
    );
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, GROUP)).toBe(true);
    expect(ctx.wuz.unavailableRequests).toHaveLength(1);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({
      chat: GROUP,
      sender: BOB,
      id: "grupo-participante",
    });

    await ctx.store.upsertChat(ctx.userId, { jid: GROUP_OLD, isGroup: true });
    await ctx.cache.putAnchor(
      ctx.userId,
      ctx.store.jidHash(GROUP_OLD),
      { waId: "grupo-sem-remetente", fromMe: false, sentAtMs: oldSentAt.getTime() },
      Date.now() + HOUR,
    );
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, GROUP_OLD)).toBe(false);
    expect(ctx.wuz.unavailableRequests).toHaveLength(1);
  });

  it("(f2) grupo fromMe sem remetente guardado usa o JID próprio", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.upsertChat(ctx.userId, { jid: GROUP_OLD, isGroup: true });
    await ctx.cache.putAnchor(
      ctx.userId,
      ctx.store.jidHash(GROUP_OLD),
      { waId: "grupo-from-me", fromMe: true, sentAtMs: oldSentAt.getTime() },
      Date.now() + HOUR,
    );
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, GROUP_OLD)).toBe(true);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({
      chat: GROUP_OLD,
      sender: OWNER_PHONE_JID,
      id: "grupo-from-me",
    });
  });

  it("(f3) sem resposta na espera, tenta uma única vez o alias @lid do remetente", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    const lid = "70000000000009@lid";
    await ctx.store.ingestParsed(
      ctx.userId,
      parsedMessage("anchor-alias", LIA, "antigo", oldSentAt, { senderJid: LIA, altChatJid: lid }),
    );
    const result = await ctx.store.syncChatHistory(ctx.userId, LIA, 10, 30);
    if (result.status !== "pending" && result.status !== "synced") throw new Error("resultado inesperado");
    expect(result).toMatchObject({ latestMessageRequested: true });
    expect(ctx.wuz.unavailableRequests).toHaveLength(2);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({ chat: LIA, sender: LIA, id: "anchor-alias" });
    expect(ctx.wuz.unavailableRequests[1]).toMatchObject({ chat: LIA, sender: lid, id: "anchor-alias" });
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(false);
    expect(ctx.wuz.unavailableRequests).toHaveLength(2);
  });

  it("(f4) 1:1 enviada por mim com remetente guardado igual ao contato usa o JID próprio", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(
      ctx.userId,
      parsedMessage("minha-msg", LIA, "enviada por mim", oldSentAt, { fromMe: true, senderJid: LIA }),
    );
    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(true);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({
      chat: LIA,
      sender: OWNER_PHONE_JID,
      id: "minha-msg",
    });
  });

  it("(g) âncora antiga sem sender continua legível e o remetente 1:1 é resolvido pelo JID da conversa", async () => {
    const oldSentAtMs = Date.now() - 30 * HOUR;
    await ctx.store.upsertChat(ctx.userId, { jid: LIA, isGroup: false });
    const legacyBlob = encryptText(
      ctx.store.config.messageEncryptionKey,
      JSON.stringify({ id: "legacy-anchor", fromMe: false, ts: oldSentAtMs }),
    );
    await ctx.db.query(
      "UPDATE chats SET sync_anchor_enc = $3 WHERE user_id = $1 AND jid_hash = $2",
      [ctx.userId, ctx.store.jidHash(LIA), legacyBlob],
    );
    await ctx.cache.putAnchor(
      ctx.userId,
      ctx.store.jidHash(LIA),
      { waId: "legacy-anchor", fromMe: false, sentAtMs: oldSentAtMs },
      Date.now() + HOUR,
    );
    const found = await ctx.store.findRecentSyncAnchor(ctx.userId, LIA);
    expect(found).toMatchObject({
      waId: "legacy-anchor",
      fromMe: false,
      sentAtMs: oldSentAtMs,
      source: "anchor",
    });
    expect(found?.senderJid).toBeUndefined();

    expect(await ctx.store.requestLatestMissingMessage(ctx.userId, LIA)).toBe(true);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({
      chat: LIA,
      sender: LIA,
      id: "legacy-anchor",
    });
  });

  it("(h) get_messages com lacuna recente dispara o pedido dentro dos limites, sem repetir", async () => {
    const oldSentAt = new Date(Date.now() - 30 * HOUR);
    await ctx.store.ingestParsed(ctx.userId, parsedMessage("anchor-gap", LIA, "antigo", oldSentAt));
    await ctx.store.upsertChat(ctx.userId, { jid: LIA, isGroup: false, at: new Date(Date.now() - 10 * MINUTE) });
    const token = await oauthToken("fetch-anchor@example.com");

    const first = await callTool(token, "get_messages", { chat_id: LIA });
    expect(first.recent_gap_suspected).toBe(true);
    expect(first.latest_message_requested).toBe(true);
    expect(String(first.note)).toContain("A mensagem mais recente desta conversa foi pedida ao celular");
    expect(ctx.wuz.unavailableRequests).toHaveLength(1);
    expect(ctx.wuz.unavailableRequests[0]).toMatchObject({
      chat: LIA,
      sender: LIA,
      id: "anchor-gap",
    });

    const second = await callTool(token, "get_messages", { chat_id: LIA });
    expect(second.recent_gap_suspected).toBe(true);
    expect(second.latest_message_requested).toBeUndefined();
    expect(ctx.wuz.unavailableRequests).toHaveLength(1);
  });
});
