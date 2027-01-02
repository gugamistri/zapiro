import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { createWuzapiClient } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

interface Ctx { db: Db; store: Store; wuz: FakeWuzapi; cache: MemoryMessageCache; server: Server; base: string }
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

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo-" + user.id)]);
  return user;
}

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

function liveMessage(id: string, chat: string, text: string, isGroup = false) {
  return {
    Info: { ID: id, Chat: chat, Sender: chat, IsGroup: isGroup, IsFromMe: false, PushName: "NomeSecreto", Timestamp: new Date().toISOString() },
    Message: { conversation: text },
  };
}

async function postWebhook(userId: string, body: unknown) {
  return fetch(ctx.base + "/webhooks/wuzapi?secret=" + encodeURIComponent("segredo-" + userId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 500);
  return entries.map((e) => e.waId).sort();
}

function anchorDump(): string {
  return JSON.stringify([...(ctx.cache as unknown as { anchors: Map<string, unknown> }).anchors.entries()]);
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
  return payload.result;
}

describe("âncora técnica em RAM", () => {
  it("guarda só ID, direção e horário de conversa bloqueada (webhook ao vivo), sem texto nem nome", async () => {
    const user = await seedConnected("anchor-live@example.com");
    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    await postWebhook(user.id, { type: "Message", event: liveMessage("b-live", BOB, "conteudo ultra secreto") });
    expect(await cachedIds(user.id, BOB)).toEqual([]);
    const anchor = await ctx.cache.getAnchor(user.id, ctx.store.jidHash(BOB));
    expect(anchor).toMatchObject({ waId: "b-live", fromMe: false });
    expect(Object.keys(anchor!).sort()).toEqual(["fromMe", "senderJid", "sentAtMs", "waId"]);
    expect(anchorDump()).not.toContain("secreto");
    expect(anchorDump()).not.toContain("NomeSecreto");
  });

  it("guarda âncora de grupo bloqueado e de mensagens antigas do HistorySync, e apaga no limpar cache e no wipe", async () => {
    const user = await seedConnected("anchor-hist@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: GROUP, name: "Família", messages: [hmsg("g-old", GROUP, { hoursAgo: 80, text: "grupo secreto", participant: BOB })] },
    ]));
    // A mensagem mais nova além da retenção fica 1h no cache para ser alcançável pela âncora.
    expect(await cachedIds(user.id, GROUP)).toEqual(["g-old"]);
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(GROUP))).toMatchObject({ waId: "g-old" });
    expect(anchorDump()).not.toContain("secreto");

    await ctx.store.clearMessageCache(user.id);
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(GROUP))).toBeNull();

    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: GROUP, messages: [hmsg("g-old2", GROUP, { hoursAgo: 80 })] }]));
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(GROUP))).toMatchObject({ waId: "g-old2" });
    await disconnectAndWipe(ctx.store, user.id);
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(GROUP))).toBeNull();
    expect(anchorDump()).toBe("[]");
  });

  it("mantém a âncora mais recente e expira com a retenção", async () => {
    let now = 1_000_000_000_000;
    const cache = new MemoryMessageCache(() => now);
    await cache.putAnchor("u", "c", { waId: "novo", fromMe: true, sentAtMs: 2000 }, now + HOUR);
    await cache.putAnchor("u", "c", { waId: "velho", fromMe: false, sentAtMs: 1000 }, now + HOUR);
    expect(await cache.getAnchor("u", "c")).toEqual({ waId: "novo", fromMe: true, sentAtMs: 2000 });
    now += HOUR + 1;
    expect(await cache.getAnchor("u", "c")).toBeNull();
  });
});

describe("cliente WuzAPI: GET /session/history", () => {
  it("envia os 5 parâmetros explícitos", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" });
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    await client.requestHistorySync("tok", { chatJid: GROUP, count: 50, oldestMsgId: "ABC", oldestMsgFromMe: false, oldestMsgTimestampMs: 1700000000123 });
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("GET");
    expect(url.pathname).toBe("/session/history");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      chat_jid: GROUP,
      count: "50",
      oldest_msg_id: "ABC",
      oldest_msg_from_me: "false",
      oldest_msg_timestamp: "1700000000123",
    });
  });
});

describe("botão Sincronizar histórico agora (Privacidade)", () => {
  it("aparece na aba Privacidade", async () => {
    await seedConnected("btn-ui@example.com");
    const res = await fetch(ctx.base + "/?tab=privacidade", { headers: { cookie: await testAuthCookie("btn-ui@example.com") } });
    const html = await res.text();
    expect(html).toContain('action="/settings/sync-history"');
    expect(html).toContain("Sincronizar histórico agora");
    const tooltip = /<div class="conn-popover sync-history-tooltip" id="sync-history-tooltip"[^>]*data-sync-history-tooltip-panel hidden>([\s\S]*?)<\/div>/.exec(html);
    expect(tooltip).not.toBeNull();
    expect(tooltip![1]).toContain("Pede ao seu celular as mensagens recentes das conversas liberadas");
    expect(tooltip![1]).toContain("A referência técnica (identificador, direção e horário, sem conteúdo)");
    expect(tooltip![1]).toContain("memória temporária");
    expect(tooltip![1]).toContain("Conversas bloqueadas não guardam essa referência.");
    const trigger = /<button type="button" class="sync-history-info-trigger" data-sync-history-tooltip-trigger aria-label="Entenda como funciona a sincronização de histórico" aria-expanded="false" aria-controls="sync-history-tooltip" aria-describedby="sync-history-tooltip">/.test(html);
    expect(trigger).toBe(true);
    const visible = html.replace(/<div[^>]*data-sync-history-tooltip-panel[^>]*>[\s\S]*?<\/div>/g, "");
    expect(visible).not.toContain("Pede ao celular as mensagens recentes das conversas liberadas.");
    expect(visible).not.toContain("A referência técnica (identificador, direção e horário, sem conteúdo)");
    const syncForm = html.indexOf('<form method="post" action="/settings/sync-history">');
    const triggerIndex = html.indexOf('aria-controls="sync-history-tooltip"');
    expect(syncForm).toBeGreaterThan(-1);
    expect(triggerIndex).toBeGreaterThan(syncForm);
    expect(html.indexOf("</form>", syncForm)).toBeLessThan(triggerIndex);
  });

  it("pede histórico só de conversas liberadas com âncora, com os 5 parâmetros", async () => {
    const user = await seedConnected("btn@example.com");
    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("bob-live", BOB, "bloqueado"));
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("lia-live", LIA, "liberado"));
    // Grupo bloqueado explicitamente pelo usuário, com âncora.
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true });
    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("g-live", GROUP, "grupo", true));

    const res = await fetch(ctx.base + "/settings/sync-history", {
      method: "POST",
      headers: { cookie: await testAuthCookie("btn@example.com"), origin: new URL(ctx.base).origin },
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?tab=privacidade&notice=sync_history_requested_1#sync-history");
    expect(ctx.wuz.historyRequests).toHaveLength(1);
    const req = ctx.wuz.historyRequests[0]!;
    expect(req).toMatchObject({ chatJid: LIA, count: 50, oldestMsgId: "lia-live", oldestMsgFromMe: false });
    expect(req.oldestMsgTimestampMs).toBeGreaterThan(Date.now() - HOUR);

    const page = await fetch(ctx.base + "/?tab=privacidade&notice=sync_history_requested_1", { headers: { cookie: await testAuthCookie("btn@example.com") } });
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Sincronização pedida ao celular para 1 conversa");
    const syncStart = pageHtml.indexOf('id="sync-history"');
    const syncEnd = pageHtml.indexOf("</section>", syncStart);
    const syncSection = pageHtml.slice(syncStart, syncEnd);
    expect(syncSection).toContain("Sincronização pedida ao celular para 1 conversa");
    expect(syncSection).toMatch(/role="status"[^>]*>[\s\S]*?Sincronização pedida/);
    expect(pageHtml).not.toContain("notice-banner");
  });

  it("exige login e avisa quando não há âncora ou o WhatsApp está desconectado", async () => {
    const origin = new URL(ctx.base).origin;
    const anon = await fetch(ctx.base + "/settings/sync-history", { method: "POST", headers: { origin }, redirect: "manual" });
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location") ?? "").toContain("/login");

    const user = await seedConnected("btn-none@example.com");
    const cookie = await testAuthCookie("btn-none@example.com");
    let res = await fetch(ctx.base + "/settings/sync-history", { method: "POST", headers: { cookie, origin }, redirect: "manual" });
    expect(res.headers.get("location")).toBe("/?tab=privacidade&notice=sync_history_no_anchor#sync-history");
    await ctx.db.query("UPDATE wa_accounts SET status = 'disconnected' WHERE user_id = $1", [user.id]);
    res = await fetch(ctx.base + "/settings/sync-history", { method: "POST", headers: { cookie, origin }, redirect: "manual" });
    expect(res.headers.get("location")).toBe("/?tab=privacidade&notice=sync_history_disconnected#sync-history");
    expect(ctx.wuz.historyRequests).toHaveLength(0);
    const pairing = await fetch(ctx.base + "/?notice=sync_history_disconnected", { headers: { cookie } });
    expect(pairing.status).toBe(200);
    const pairingHtml = await pairing.text();
    expect(pairingHtml).toContain("O WhatsApp não está conectado. Conecte o WhatsApp para sincronizar o histórico.");
    expect(pairingHtml).toMatch(/callout callout-warn notice-banner" role="alert">[\s\S]*?O WhatsApp não está conectado/);
    expect(pairingHtml).toContain("m21.73 18");
    const noticeIndex = pairingHtml.indexOf("O WhatsApp não está conectado");
    const cardIndex = pairingHtml.indexOf('class="pair-card');
    expect(cardIndex).toBeGreaterThan(-1);
    expect(noticeIndex).toBeGreaterThan(-1);
    expect(noticeIndex).toBeLessThan(cardIndex);
  });

  it("resposta do botão respeita a retenção: mensagens além da janela não entram", async () => {
    const user = await seedConnected("btn-ret@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("lia-live", LIA, "oi"));
    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("old", LIA, { hoursAgo: 50 }), hmsg("recent", LIA, { hoursAgo: 2 })] }], 6));
    };
    await ctx.store.requestRecentHistorySync(user.id);
    expect((await cachedIds(user.id, LIA)).sort()).toEqual(["lia-live", "recent"]);
  });
});

describe("tool sync_chat_history", () => {
  it("recusa conversa bloqueada e não chama o WuzAPI", async () => {
    const user = await seedConnected("tool-blocked@example.com");
    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("bob-live", BOB, "x"));
    const token = await oauthToken("tool-blocked@example.com");
    const result = await callTool(token, "sync_chat_history", { chat_id: BOB });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/bloqueado/);
    expect(ctx.wuz.historyRequests).toHaveLength(0);
  });

  it("explica quando não há âncora", async () => {
    const user = await seedConnected("tool-noanchor@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const token = await oauthToken("tool-noanchor@example.com");
    const result = await callTool(token, "sync_chat_history", { chat_id: LIA });
    const body = JSON.parse(result.content[0]!.text);
    expect(body).toMatchObject({ synced: false, status: "no_anchor" });
    expect(body.note).toMatch(/pelo menos uma mensagem/);
    expect(ctx.wuz.historyRequests).toHaveLength(0);
  });

  it("conversa recém-liberada: usa a âncora técnica, espera o HistorySync e guarda mensagens além de 24h por 1h em RAM", async () => {
    const user = await seedConnected("tool-sync@example.com");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true });
    // Grupos novos nascem em só leitura (PR #26); bloqueia explicitamente para simular o grupo recém-liberado.
    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("g-anchor", GROUP, "bloqueado ainda", true));
    expect((await ctx.store.getChat(user.id, GROUP))?.permission).toBe("blocked");
    expect(await cachedIds(user.id, GROUP)).toEqual([]);
    await ctx.store.setChatPermission(user.id, GROUP, "read");

    const now = Date.now();
    ctx.wuz.onHistoryRequest = async (input) => {
      expect(input).toMatchObject({ chatJid: GROUP, count: 30, oldestMsgId: "g-anchor" });
      setTimeout(() => {
        void postWebhook(user.id, {
          type: "HistorySync",
          event: sync([{ ID: GROUP, messages: [
            hmsg("g-3d", GROUP, { hoursAgo: 72, text: "três dias atrás", participant: BOB }),
            hmsg("g-2h", GROUP, { hoursAgo: 2, text: "duas horas atrás", participant: BOB }),
          ] }], "ON_DEMAND"),
        });
      }, 50);
    };
    const token = await oauthToken("tool-sync@example.com");
    const started = Date.now();
    const result = await callTool(token, "sync_chat_history", { chat_id: GROUP, count: 30 });
    expect(Date.now() - started).toBeLessThan(8000);
    const body = JSON.parse(result.content[0]!.text);
    expect(body).toMatchObject({ synced: true, status: "synced", imported_count: 2, imported_older_than_retention: 1, ttl_minutes: 60, retention_hours: 24 });
    expect(body.messages.map((m: { id: string }) => m.id).sort()).toEqual(["g-2h", "g-3d"]);
    const old = await ctx.cache.get(user.id, ctx.store.jidHash(GROUP), "g-3d");
    expect(old).not.toBeNull();
    expect(old!.expiresAtMs).toBeGreaterThan(now + HOUR - 5000);
    expect(old!.expiresAtMs).toBeLessThanOrEqual(Date.now() + HOUR + 1000);
    expect(old!.payload).not.toContain("três dias");

    // Sem pedido ativo, um HistorySync comum continua respeitando as 24h.
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: GROUP, messages: [hmsg("g-4d", GROUP, { hoursAgo: 96, participant: BOB })] }]));
    expect(await cachedIds(user.id, GROUP)).not.toContain("g-4d");

    const read = await callTool(token, "get_messages", { chat_id: GROUP });
    expect(read.content[0]!.text).toContain("três dias atrás");
  });

  it("storeOlderOnDemand com retenção de 7 dias não corta uma conversa já com 1400 mensagens", async () => {
    const user = await seedConnected("tool-sync-older-cap@example.com");
    await ctx.store.setRetention(user.id, 168);
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });
    const now = Date.now();
    const hash = ctx.store.jidHash(LIA);
    for (let i = 0; i < 1400; i += 1) {
      const sentAtMs = now - (1400 - i) * 1000;
      await ctx.cache.put(
        {
          userId: user.id,
          chatHash: hash,
          waId: "live-" + i,
          payload: "v1.cripto",
          sentAtMs,
          expiresAtMs: sentAtMs + 168 * HOUR,
        },
        1400,
      );
    }
    const fullUser = await ctx.store.getUser(user.id);
    const oldMessage = {
      waId: "old-extra",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text" as const,
      text: "mensagem antiga",
      sentAt: new Date(now - 200 * HOUR),
      media: null,
    };
    const stored = await (ctx.store as unknown as {
      storeOlderOnDemand: (userId: string, user: unknown, message: unknown, nowMs: number) => Promise<boolean>;
    }).storeOlderOnDemand(user.id, fullUser, oldMessage, now);
    expect(stored).toBe(true);
    const entries = await ctx.cache.listChat(user.id, hash, 2000);
    expect(entries).toHaveLength(1401);
    expect(entries.some((entry) => entry.waId === "old-extra")).toBe(true);
  });

  it("retenção de 7 dias: mensagens até 168h seguem a retenção; além de 168h sob demanda ou na reconexão ficam 1h", async () => {
    const user = await seedConnected("tool-sync-week@example.com");
    await ctx.store.setRetention(user.id, 168);
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true });
    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("g-anchor-week", GROUP, "bloqueado ainda", true));
    await ctx.store.setChatPermission(user.id, GROUP, "read");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false });

    const now = Date.now();
    ctx.wuz.onHistoryRequest = async () => {
      setTimeout(() => {
        void postWebhook(user.id, {
          type: "HistorySync",
          event: sync([{ ID: GROUP, messages: [
            hmsg("g-100h", GROUP, { hoursAgo: 100, text: "cem horas", participant: BOB }),
            hmsg("g-200h", GROUP, { hoursAgo: 200, text: "duzentas horas", participant: BOB }),
          ] }], "ON_DEMAND"),
        });
      }, 50);
    };
    const token = await oauthToken("tool-sync-week@example.com");
    const result = await callTool(token, "sync_chat_history", { chat_id: GROUP, count: 30 });
    const body = JSON.parse(result.content[0]!.text);
    expect(body).toMatchObject({
      synced: true,
      status: "synced",
      imported_count: 2,
      imported_older_than_retention: 1,
      ttl_minutes: 60,
      retention_hours: 168,
      max_retention_hours: 168,
    });
    const inside = await ctx.cache.get(user.id, ctx.store.jidHash(GROUP), "g-100h");
    expect(inside).not.toBeNull();
    expect(inside!.expiresAtMs).toBeGreaterThan(now + 60 * HOUR);
    const old = await ctx.cache.get(user.id, ctx.store.jidHash(GROUP), "g-200h");
    expect(old).not.toBeNull();
    expect(old!.expiresAtMs).toBeGreaterThan(now + HOUR - 5000);
    expect(old!.expiresAtMs).toBeLessThanOrEqual(Date.now() + HOUR + 1000);

    await ctx.store.ingestHistorySyncEvent(
      user.id,
      sync([{ ID: LIA, messages: [hmsg("reconnect-200h", LIA, { hoursAgo: 200 })] }]),
      now,
    );
    const reconnected = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "reconnect-200h");
    expect(reconnected).not.toBeNull();
    expect(reconnected!.expiresAtMs).toBeLessThanOrEqual(Date.now() + HOUR + 1000);
  });

  it("usa a mensagem mais antiga do cache como âncora para paginar para trás", async () => {
    const user = await seedConnected("tool-page@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("lia-old", LIA, { hoursAgo: 5 }), hmsg("lia-new", LIA, { hoursAgo: 1 })] }]));
    const anchor = await ctx.store.findSyncAnchor(user.id, LIA);
    expect(anchor).toMatchObject({ waId: "lia-old", source: "cache" });
  });

  it("lote comum (não ON_DEMAND) que chega durante um pedido não traz mensagens além da retenção nem encerra a espera", async () => {
    const user = await seedConnected("tool-race@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("lia-live", LIA, "oi"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    ctx.wuz.onHistoryRequest = async () => {
      // HistorySync de pareamento (syncType 3) citando a mesma conversa, com mensagem antiga.
      await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("pairing-old", LIA, { hoursAgo: 70 })] }], 3));
      await gate;
      await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("od-old", LIA, { hoursAgo: 70 })] }], 6));
    };
    const promise = ctx.store.syncChatHistory(user.id, LIA, 50, 5000);
    await new Promise((r) => setTimeout(r, 300));
    expect(await cachedIds(user.id, LIA)).not.toContain("pairing-old");
    release();
    const result = await promise;
    expect(result.status).toBe("synced");
    expect(await cachedIds(user.id, LIA)).toContain("od-old");
  });

  it("responde pendente se o celular não devolver o HistorySync", async () => {
    const user = await seedConnected("tool-timeout@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveMessage("lia-live", LIA, "oi"));
    const result = await ctx.store.syncChatHistory(user.id, LIA, 50, 200);
    expect(result.status).toBe("pending");
    expect(ctx.wuz.historyRequests).toHaveLength(1);
  });
});
