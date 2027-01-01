import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache, RedisMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";

interface Ctx { db: Db; store: Store; wuz: FakeWuzapi; cache: MemoryMessageCache; server: Server; base: string }
let ctx: Ctx;
let redisStartedAtMs: number | null = null;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  redisStartedAtMs = null;
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache(() => Date.now(), () => redisStartedAtMs);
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

async function seedConnected(email: string, retention = 24) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo-" + user.id)]);
  await ctx.store.setRetention(user.id, retention as 1 | 6 | 24 | 72 | 120 | 168);
  return user;
}

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, opts: { text?: string; hoursAgo?: number } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id },
      messageTimestamp: secsAgo(opts.hoursAgo ?? 0.2),
      pushName: "NomeSecreto",
      message: { conversation: opts.text ?? "texto secreto " + id },
    },
  };
}

function sync(conversations: unknown[]) {
  return { Data: { syncType: 3, conversations } };
}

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

async function callTool(token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return JSON.parse(payload.result.content[0]!.text) as Record<string, unknown>;
}

async function putAnchor(userId: string, jid: string, hoursAgo = 48) {
  await ctx.cache.putAnchor(
    userId,
    ctx.store.jidHash(jid),
    { waId: "anchor-" + jid, fromMe: false, sentAtMs: Date.now() - hoursAgo * HOUR },
    Date.now() + 24 * HOUR,
  );
}

describe("explicações para leituras vazias", () => {
  it("get_messages fora da retenção informa outside_retention e sugere sync quando há âncora", async () => {
    const user = await seedConnected("outside@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, at: new Date(Date.now() - 48 * HOUR) });
    await putAnchor(user.id, LIA, 48);
    const token = await oauthToken(user.email);

    const withAnchor = await callTool(token, "get_messages", { chat_id: LIA });
    expect(withAnchor).toMatchObject({
      chat_id: LIA,
      messages: [],
      empty_reason: "outside_retention",
      suggest_sync: true,
    });
    expect(withAnchor.empty_reason_text).toContain("anterior à janela de retenção (24 horas)");
    expect(withAnchor.empty_reason_text).toContain("memória temporária");
    expect(withAnchor.sync_hint).toContain("sync_chat_history");
    expect(withAnchor.sync_hint).toContain("chat_id");
    expect(JSON.stringify(withAnchor)).not.toMatch(/\bRAM\b/);

    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false, at: new Date(Date.now() - 48 * HOUR) });
    const withoutAnchor = await callTool(token, "get_messages", { chat_id: BOB });
    expect(withoutAnchor).toMatchObject({
      chat_id: BOB,
      messages: [],
      empty_reason: "outside_retention",
      suggest_sync: false,
    });
    expect(withoutAnchor.empty_reason_text).toContain("mensagem nova");
    expect(withoutAnchor.sync_hint).toBeUndefined();
  });

  it("get_messages detecta memória reiniciada quando o cache começou depois da última atividade", async () => {
    const user = await seedConnected("restart@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, at: new Date(Date.now() - HOUR) });
    await putAnchor(user.id, LIA, 1);
    redisStartedAtMs = Date.now() - 30 * 60_000;
    const token = await oauthToken(user.email);

    const body = await callTool(token, "get_messages", { chat_id: LIA });
    expect(body).toMatchObject({
      chat_id: LIA,
      messages: [],
      empty_reason: "memory_cleared",
      suggest_sync: true,
    });
    expect(body.empty_reason_text).toContain("A memória temporária foi reiniciada depois da última mensagem desta conversa");
    expect(body.sync_hint).toContain("sync_chat_history");
    expect(JSON.stringify(body)).not.toMatch(/\bRAM\b/);
  });

  it("get_messages de conversa recém-liberada sem âncora informa just_allowed e não sugere sync", async () => {
    const user = await seedConnected("just@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, at: new Date(Date.now() - 10 * 60_000) });
    const token = await oauthToken(user.email);

    const body = await callTool(token, "get_messages", { chat_id: LIA });
    expect(body).toMatchObject({
      chat_id: LIA,
      messages: [],
      empty_reason: "just_allowed",
      suggest_sync: false,
    });
    expect(body.empty_reason_text).toContain("Esta conversa foi liberada há pouco ou o Zapiro ainda não conhece nenhuma mensagem dela.");
    expect(body.empty_reason_text).toContain("mensagem nova");
    expect(body.sync_hint).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/\bRAM\b/);
  });

  it("search_messages sem correspondência informa no_match e não sugere sync", async () => {
    const user = await seedConnected("nomatch@example.com", 24);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { text: "combinado na padaria" })] },
    ]));
    const token = await oauthToken(user.email);

    const body = await callTool(token, "search_messages", { query: "termo-inexistente-xyz" });
    expect(body).toMatchObject({
      query: "termo-inexistente-xyz",
      hits: [],
      empty_reason: "no_match",
      suggest_sync: false,
    });
    expect(body.empty_reason_text).toBe("Nenhuma mensagem na memória temporária contém esse termo.");
    expect(body.sync_hint).toBeUndefined();
  });

  it("search_messages sem mensagens no cache usa a conversa liberada mais recente e orienta list_chats", async () => {
    const user = await seedConnected("search-empty@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, at: new Date(Date.now() - 48 * HOUR) });
    await putAnchor(user.id, LIA, 48);
    const token = await oauthToken(user.email);

    const body = await callTool(token, "search_messages", { query: "qualquer coisa" });
    expect(body).toMatchObject({
      hits: [],
      empty_reason: "outside_retention",
      suggest_sync: true,
    });
    expect(body.sync_hint).toContain("list_chats");
    expect(body.sync_hint).toContain("sync_chat_history");
    expect(body.sync_hint).toContain("chat_id");
  });

  it("resultados não vazios não trazem os campos novos", async () => {
    const user = await seedConnected("nonempty@example.com", 24);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { text: "combinado na padaria" })] },
    ]));
    const token = await oauthToken(user.email);

    const read = await callTool(token, "get_messages", { chat_id: LIA });
    expect(read.messages).toHaveLength(1);
    for (const key of ["empty_reason", "empty_reason_text", "suggest_sync", "sync_hint"]) {
      expect(read).not.toHaveProperty(key);
    }

    const search = await callTool(token, "search_messages", { query: "padaria" });
    expect(search.hits).toHaveLength(1);
    for (const key of ["empty_reason", "empty_reason_text", "suggest_sync", "sync_hint"]) {
      expect(search).not.toHaveProperty(key);
    }
  });

  it("get_messages com âncora, atividade recente e cache vazio informa no_cached_messages e sugere sync", async () => {
    const user = await seedConnected("nocache@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, at: new Date(Date.now() - HOUR) });
    await putAnchor(user.id, LIA, 1);
    redisStartedAtMs = Date.now() - 5 * HOUR;
    const token = await oauthToken(user.email);
    const body = await callTool(token, "get_messages", { chat_id: LIA });
    expect(body).toMatchObject({ messages: [], empty_reason: "no_cached_messages", suggest_sync: true });
    expect(body.sync_hint).toContain("sync_chat_history");
  });

  it("memory_cleared sem âncora não sugere sync e pede uma mensagem nova", async () => {
    const user = await seedConnected("restart-noanchor@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, at: new Date(Date.now() - HOUR) });
    redisStartedAtMs = Date.now() - 30 * 60_000;
    const token = await oauthToken(user.email);
    const body = await callTool(token, "get_messages", { chat_id: LIA });
    expect(body).toMatchObject({ messages: [], empty_reason: "memory_cleared", suggest_sync: false });
    expect(body.empty_reason_text).toContain("mensagem nova");
  });

  it("cache em memória sem Redis conhece o início do processo", async () => {
    const cache = new MemoryMessageCache();
    const started = await cache.startedAtMs();
    expect(started).not.toBeNull();
    expect(started!).toBeLessThanOrEqual(Date.now());
    expect(started!).toBeGreaterThan(Date.now() - process.uptime() * 1000 - 5_000);
  });

  it("search_messages ignora mensagens que sobraram de conversa bloqueada", async () => {
    const user = await seedConnected("blocked-left@example.com", 24);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { text: "combinado na padaria" })] },
    ]));
    await ctx.store.setChatPermission(user.id, LIA, "blocked");
    const token = await oauthToken(user.email);
    const body = await callTool(token, "search_messages", { query: "padaria" });
    expect(body.hits).toEqual([]);
    expect(body.empty_reason).not.toBe("no_match");
    expect(String(body.empty_reason_text)).not.toContain("desta conversa");
    expect(JSON.stringify(body)).not.toMatch(/\bRAM\b/);
  });

  it("search_messages sem conversas liberadas não fala em conversa liberada há pouco", async () => {
    const user = await seedConnected("none-readable@example.com", 24);
    const token = await oauthToken(user.email);
    const body = await callTool(token, "search_messages", { query: "qualquer" });
    expect(body.hits).toEqual([]);
    expect(body.empty_reason).toBe("no_cached_messages");
    expect(body.suggest_sync).toBe(false);
    expect(body.empty_reason_text).toContain("Não há conversas liberadas");
  });

  it("get_messages de conversa bloqueada continua com o erro de sempre", async () => {
    const user = await seedConnected("blocked-get@example.com", 24);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    await ctx.store.setChatPermission(user.id, LIA, "blocked");
    const token = await oauthToken(user.email);
    const response = await fetch(ctx.base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_messages", arguments: { chat_id: LIA } } }),
    });
    const text = await response.text();
    expect(text).toContain("Chat bloqueado ou inexistente.");
    expect(text).not.toContain("empty_reason");
  });
});

const hasRedis = (() => {
  try {
    const probe = spawn("redis-server", ["--version"]);
    probe.on("error", () => undefined);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasRedis)("início do Redis", () => {
  it("startedAtMs fica perto de agora menos o uptime", async () => {
    const portServer = createServer();
    await new Promise<void>((resolve) => portServer.listen(0, "127.0.0.1", resolve));
    const address = portServer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => portServer.close(() => resolve()));
    const proc: ChildProcess = spawn("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    let cache: RedisMessageCache | null = null;
    try {
      for (let i = 0; i < 50 && !cache; i++) {
        try {
          cache = await RedisMessageCache.connect("redis://127.0.0.1:" + port);
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      expect(cache).not.toBeNull();
      const started = await cache!.startedAtMs();
      expect(started).not.toBeNull();
      expect(Math.abs(Date.now() - started!)).toBeLessThan(15_000);
    } finally {
      await cache?.close();
      proc.kill();
    }
  });
});
