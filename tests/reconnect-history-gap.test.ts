import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseHistorySyncEvent } from "../src/events.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const MINUTE = 60_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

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
  ctx = { db, store, wuz, cache, server, base };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  return user;
}

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, opts: { ts?: number; content?: Record<string, unknown> } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id },
      messageTimestamp: opts.ts ?? secsAgo(1),
      pushName: "Lia",
      message: opts.content ?? { conversation: "texto " + id },
    },
  };
}

function sync(conversations: unknown[], syncType?: number | string) {
  const data: Record<string, unknown> = { conversations };
  if (syncType !== undefined) data.syncType = syncType;
  return { Data: data };
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 500);
  return entries.map((e) => e.waId).sort();
}

async function clearLastMessageAt(userId: string, jid: string): Promise<void> {
  await ctx.db.query(
    "UPDATE chats SET last_message_at = NULL WHERE user_id = $1 AND jid_hash = $2",
    [userId, ctx.store.jidHash(jid)],
  );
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

describe("HistorySync: metadados de conversa e last_message_at", () => {
  it("lê conversationTimestamp/lastMsgTimestamp e inclui conversa sem mensagens no lote", () => {
    const now = Date.now();
    const ts = Math.floor((now - HOUR) / 1000);
    const parsed = parseHistorySyncEvent(
      sync([
        { ID: LIA, name: "Lia", conversationTimestamp: ts, messages: [hmsg("m1", LIA, { ts })] },
        { ID: GROUP, name: "Família", lastMsgTimestamp: ts - 60 },
        { ID: "status@broadcast", conversationTimestamp: ts, messages: [hmsg("s1", "status@broadcast", { ts })] },
      ]),
      now,
    );
    expect(parsed.conversations).toEqual([
      { chatJid: LIA, altChatJid: null, isGroup: false, name: "Lia", lastActivityMs: ts * 1000 },
      { chatJid: GROUP, altChatJid: null, isGroup: true, name: "Família", lastActivityMs: (ts - 60) * 1000 },
    ]);
  });

  it("mensagens todas além da retenção atualizam last_message_at da conversa existente (antes ficava NULL)", async () => {
    const user = await seedConnected("old-ret@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, name: "Lia" });
    await clearLastMessageAt(user.id, LIA);
    expect((await ctx.store.getChat(user.id, LIA))?.last_message_at).toBeNull();

    const oldTs = secsAgo(72);
    const result = await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("old", LIA, { ts: oldTs })] }]),
    );
    expect(result.skippedOld).toBe(1);
    // A mensagem mais nova do lote vira âncora; o conteúdo dela fica 1h no cache para ser alcançável.
    expect(await cachedIds(user.id, LIA)).toEqual(["old"]);
    const chat = await ctx.store.getChat(user.id, LIA);
    expect(new Date(chat!.last_message_at as string).getTime()).toBe(oldTs * 1000);
  });

  it("metadado conversationTimestamp mais novo que as mensagens do lote avança last_message_at, inclusive sem mensagens", async () => {
    const user = await seedConnected("meta@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, name: "Lia" });
    await clearLastMessageAt(user.id, LIA);
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Família" });
    await clearLastMessageAt(user.id, GROUP);

    const metaTs = secsAgo(0.5);
    const oldMsgTs = secsAgo(2);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([
        { ID: LIA, conversationTimestamp: metaTs, messages: [hmsg("m1", LIA, { ts: oldMsgTs })] },
        { ID: GROUP, lastMsgTimestamp: secsAgo(0.3) },
        { ID: BOB, conversationTimestamp: secsAgo(0.4) },
      ]),
    );

    const lia = await ctx.store.getChat(user.id, LIA);
    expect(new Date(lia!.last_message_at as string).getTime()).toBe(metaTs * 1000);
    const group = await ctx.store.getChat(user.id, GROUP);
    expect(new Date(group!.last_message_at as string).getTime()).toBe(secsAgo(0.3) * 1000);
    // Metadado isolado não cria conversa nova.
    expect(await ctx.store.getChat(user.id, BOB)).toBeNull();
  });
});

describe("HistorySync: tipos de lote", () => {
  it("processa INITIAL_BOOTSTRAP (ausente/0), FULL, RECENT, PUSH_NAME, NON_BLOCKING_DATA, ON_DEMAND e chunks; descarta só INITIAL_STATUS_V3", async () => {
    const user = await seedConnected("types@example.com");
    const batches: Array<{ chat: string; event: Record<string, unknown> }> = [];
    const makeChat = (i: number) => `55119333300${String(i).padStart(2, "0")}@s.whatsapp.net`;
    const variants: Array<number | string | undefined> = [
      undefined,
      0,
      "INITIAL_BOOTSTRAP",
      2,
      "FULL",
      3,
      "RECENT",
      4,
      "PUSH_NAME",
      5,
      "NON_BLOCKING_DATA",
      6,
      "ON_DEMAND",
    ];
    variants.forEach((syncType, i) => {
      const chat = makeChat(i);
      batches.push({
        chat,
        event: sync([{ ID: chat, messages: [hmsg("t" + i, chat)] }], syncType),
      });
    });
    for (const batch of batches) {
      await ctx.store.ingestHistorySyncEvent(user.id, batch.event);
    }
    for (let i = 0; i < variants.length; i += 1) {
      expect(await cachedIds(user.id, makeChat(i))).toEqual(["t" + i]);
    }

    const statusChat = "5511933339999@s.whatsapp.net";
    for (const syncType of [1, "1", "INITIAL_STATUS_V3"]) {
      await ctx.store.ingestHistorySyncEvent(
        user.id,
        sync([{ ID: statusChat, messages: [hmsg("status-" + String(syncType), statusChat)] }], syncType),
      );
    }
    expect(await cachedIds(user.id, statusChat)).toEqual([]);
    expect(await ctx.store.getChat(user.id, statusChat)).toBeNull();
  });
});

describe("lacuna recente entre last_message_at e a mensagem mais nova", () => {
  it("get_messages e sync_chat_history retornam recent_gap_suspected e a nota", async () => {
    const user = await seedConnected("gap@example.com");
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("old", LIA, { ts: secsAgo(2) })] }]),
    );
    await ctx.store.upsertChat(user.id, {
      jid: LIA,
      isGroup: false,
      at: new Date(Date.now() - 10 * MINUTE),
    });
    const token = await oauthToken("gap@example.com");

    const got = await callTool(token, "get_messages", { chat_id: LIA });
    expect(got.recent_gap_suspected).toBe(true);
    expect(got.note).toMatch(/provavelmente não chegaram ao Zapiro/);
    expect(got.note).toMatch(/qualquer mensagem nova na conversa/i);
    expect(got.note).toMatch(/conversa com você mesmo/);
    expect(String(got.note)).not.toMatch(/\bRAM\b/);

    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(
        user.id,
        sync([{ ID: LIA, messages: [hmsg("older", LIA, { ts: secsAgo(4) })] }], "ON_DEMAND"),
      );
    };
    const synced = await callTool(token, "sync_chat_history", { chat_id: LIA, count: 10 });
    expect(synced).toMatchObject({ synced: true, status: "synced", recent_gap_suspected: true });
    expect(synced.note).toMatch(/provavelmente não chegaram ao Zapiro/);
  });

  it("sem mensagens no cache, compara last_message_at com a âncora persistida/técnica", async () => {
    const user = await seedConnected("gap-anchor@example.com");
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("anchor", LIA, { ts: secsAgo(3) })] }]),
    );
    await ctx.store.clearMessageCache(user.id);
    expect(await ctx.store.listMessages(user.id, LIA, 10, false)).toEqual([]);
    await ctx.store.upsertChat(user.id, {
      jid: LIA,
      isGroup: false,
      at: new Date(Date.now() - 30 * MINUTE),
    });
    const token = await oauthToken("gap-anchor@example.com");

    const got = await callTool(token, "get_messages", { chat_id: LIA });
    expect(got.recent_gap_suspected).toBe(true);
    expect(got.note).toMatch(/provavelmente não chegaram ao Zapiro/);
  });

  it("não retorna recent_gap_suspected quando não há lacuna (com tolerância de segundos)", async () => {
    const user = await seedConnected("no-gap@example.com");
    const msgTs = secsAgo(1);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("recent", LIA, { ts: msgTs })] }]),
    );
    await ctx.store.upsertChat(user.id, {
      jid: LIA,
      isGroup: false,
      at: new Date(msgTs * 1000 + 2 * MINUTE),
    });
    const token = await oauthToken("no-gap@example.com");

    const got = await callTool(token, "get_messages", { chat_id: LIA });
    expect(got.recent_gap_suspected).toBeUndefined();
    expect(got.note).toBeUndefined();

    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(
        user.id,
        sync([{ ID: LIA, messages: [hmsg("older", LIA, { ts: secsAgo(3) })] }], "ON_DEMAND"),
      );
    };
    const synced = await callTool(token, "sync_chat_history", { chat_id: LIA, count: 10 });
    expect(synced).toMatchObject({ synced: true, status: "synced" });
    expect(synced.recent_gap_suspected).toBeUndefined();
    expect(String(synced.note)).not.toMatch(/provavelmente não chegaram/);
  });
});


describe("HistorySync de reconexão: mensagem mais nova além da retenção", () => {
  it("guarda só a mensagem mais nova do lote, com expiração ~1h, e ela aparece em listMessages", async () => {
    const user = await seedConnected("reconnect-old@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, name: "Lia" });
    const now = Date.now();
    const result = await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [
        hmsg("old-older", LIA, { ts: secsAgo(96, now), content: { conversation: "antiga demais" } }),
        hmsg("old-newest", LIA, { ts: secsAgo(72, now), content: { conversation: "mais nova antiga" } }),
      ] }]),
      now,
    );
    expect(result.skippedOld).toBe(2);
    expect(await cachedIds(user.id, LIA)).toEqual(["old-newest"]);
    const entry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "old-newest");
    expect(entry).not.toBeNull();
    expect(entry!.expiresAtMs).toBeGreaterThanOrEqual(now + HOUR);
    expect(entry!.expiresAtMs).toBeLessThanOrEqual(now + HOUR + 5000);
    expect(entry!.payload).not.toContain("mais nova antiga");
    expect(await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "old-older")).toBeNull();
    const listed = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(listed.map((m) => m.id)).toEqual(["old-newest"]);
    expect(listed[0]?.text).toBe("mais nova antiga");
  });

  it("não guarda a mensagem antiga se o cache já tem uma mensagem mais nova", async () => {
    const user = await seedConnected("reconnect-newer@example.com");
    const now = Date.now();
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("recent", LIA, { ts: secsAgo(1, now) })] }]),
      now,
    );
    expect(await cachedIds(user.id, LIA)).toEqual(["recent"]);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("old", LIA, { ts: secsAgo(72, now) })] }]),
      now,
    );
    expect(await cachedIds(user.id, LIA)).toEqual(["recent"]);
  });

  it("conversa bloqueada não guarda", async () => {
    const user = await seedConnected("reconnect-blocked@example.com");
    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    const now = Date.now();
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: BOB, messages: [hmsg("bob-old", BOB, { ts: secsAgo(72, now) })] }]),
      now,
    );
    expect(await cachedIds(user.id, BOB)).toEqual([]);
  });

  it("alias @lid conhecido bloqueado também impede guardar", async () => {
    const user = await seedConnected("reconnect-alias-blocked@example.com");
    const lid = "998877665544@lid";
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    await ctx.store.upsertChat(user.id, { jid: lid, isGroup: false });
    await ctx.store.setChatPermission(user.id, lid, "blocked");
    const now = Date.now();
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, lidJID: lid, messages: [hmsg("lid-old", LIA, { ts: secsAgo(72, now) })] }]),
      now,
    );
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    expect(await cachedIds(user.id, lid)).toEqual([]);
  });

  it("lote ON_DEMAND não guarda a mensagem antiga pela regra de reconexão", async () => {
    const user = await seedConnected("reconnect-on-demand@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const now = Date.now();
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("od-old", LIA, { ts: secsAgo(72, now) })] }], "ON_DEMAND"),
      now,
    );
    expect(await cachedIds(user.id, LIA)).toEqual([]);
  });

  it("mensagem antiga apagada pelo usuário não volta em lote de reconexão", async () => {
    const user = await seedConnected("reconnect-erased@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const now = Date.now();
    const batch = sync([{ ID: LIA, messages: [hmsg("erased-old", LIA, { ts: secsAgo(72, now) })] }]);
    await ctx.store.ingestHistorySyncEvent(user.id, batch, now);
    expect(await cachedIds(user.id, LIA)).toEqual(["erased-old"]);
    await ctx.store.clearMessageCache(user.id);
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    await ctx.store.ingestHistorySyncEvent(user.id, batch, now);
    expect(await cachedIds(user.id, LIA)).toEqual([]);
  });

  it("mensagem dentro da retenção continua pelo caminho normal", async () => {
    const user = await seedConnected("reconnect-inside@example.com");
    const now = Date.now();
    const ts = secsAgo(2, now);
    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("inside", LIA, { ts, content: { conversation: "recente" } })] }]),
      now,
    );
    expect(await cachedIds(user.id, LIA)).toEqual(["inside"]);
    const entry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "inside");
    expect(entry).not.toBeNull();
    expect(entry!.expiresAtMs).toBe(ts * 1000 + 24 * HOUR);
    expect(entry!.expiresAtMs).toBeGreaterThan(now + 20 * HOUR);
    const listed = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(listed.map((m) => m.id)).toEqual(["inside"]);
    expect(listed[0]?.text).toBe("recente");
  });
});
