import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const CLIENT_NAME = "Assistente Teste";

interface Ctx { db: Db; store: Store; wuz: FakeWuzapi; cache: MemoryMessageCache; server: Server; base: string }
let ctx: Ctx;

interface LogRow {
  id: string | number;
  user_id: string;
  client_id: string | null;
  client_name: string | null;
  tool_name: string;
  outcome: string;
  error_code: string | null;
  latency_ms: number;
  result_count: number | null;
  is_group: boolean | null;
  retention_hours: number | null;
  sync_status: string | null;
  created_at: Date | string;
}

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
  await migrate(db); // idempotente: a tabela nova é criada com IF NOT EXISTS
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
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function seedConnected(email: string, retention?: 1 | 6 | 24) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo-" + user.id)]);
  if (retention) await ctx.store.setRetention(user.id, retention);
  return user;
}

function secsAgo(hours: number): number {
  return Math.floor((Date.now() - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, opts: { hoursAgo?: number; text?: string; participant?: string } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id, ...(opts.participant ? { participant: opts.participant } : {}) },
      messageTimestamp: secsAgo(opts.hoursAgo ?? 1),
      pushName: "NomeSecreto",
      message: { conversation: opts.text ?? "texto secreto " + id },
    },
  };
}

function sync(conversations: unknown[], syncType: number | string = 3) {
  return { Data: { syncType, conversations } };
}

async function postWebhook(userId: string, body: unknown) {
  return fetch(ctx.base + "/webhooks/wuzapi?secret=" + encodeURIComponent("segredo-" + userId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function oauth(email: string): Promise<{ token: string; clientId: string }> {
  const cookie = await testAuthCookie(email);
  const registered = await fetch(ctx.base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: ["http://localhost:9999/callback"], token_endpoint_auth_method: "none" }),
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
  return { token: ((await tokenResponse.json()) as { access_token: string }).access_token, clientId: client.client_id };
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return parsed.result;
}

async function logs(): Promise<LogRow[]> {
  return (await ctx.db.query<LogRow>("SELECT * FROM mcp_call_log ORDER BY id")).rows;
}

/** A gravação é assíncrona (não bloqueia a resposta): espera até haver N linhas. */
async function waitForLogs(n: number): Promise<LogRow[]> {
  for (let i = 0; i < 100; i++) {
    const rows = await logs();
    if (rows.length >= n) {
      await new Promise((r) => setTimeout(r, 30));
      return logs();
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return logs();
}

/** Nenhum valor textual da linha pode conter conteúdo, busca, nomes, telefones ou JIDs. */
function assertNoSensitiveData(rows: LogRow[], secrets: string[]) {
  for (const row of rows) {
    const dump = JSON.stringify(row);
    for (const secret of secrets) expect(dump, "vazou: " + secret).not.toContain(secret);
    expect(dump).not.toMatch(/@(s\.whatsapp\.net|g\.us|lid|broadcast)/);
    expect(dump).not.toMatch(/\b\d{8,}\b/);
  }
}

describe("mcp_call_log: chamadas bem-sucedidas", () => {
  it("registra as 5 tools com tool_name, outcome, result_count, is_group, retention_hours, sync_status, cliente e latência", async () => {
    const user = await seedConnected("ok@example.com", 6);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { text: "mensagem secreta da lia" })] },
      { ID: GROUP, messages: [hmsg("g-1", GROUP, { participant: BOB, text: "mensagem secreta do grupo" })] },
    ]));
    await ctx.store.setChatPermission(user.id, LIA, "reply");
    const { token, clientId } = await oauth("ok@example.com");

    expect((await callTool(token, "list_chats", {})).isError).toBeFalsy();
    expect((await callTool(token, "get_messages", { chat_id: GROUP })).isError).toBeFalsy();
    expect((await callTool(token, "search_messages", { query: "secreta" })).isError).toBeFalsy();
    expect((await callTool(token, "send_message", { chat_id: LIA, text: "resposta secreta enviada" })).isError).toBeFalsy();
    ctx.wuz.onHistoryRequest = async () => {
      setTimeout(() => {
        void postWebhook(user.id, { type: "HistorySync", event: sync([{ ID: LIA, messages: [hmsg("lia-old", LIA, { hoursAgo: 30, text: "antiga secreta" })] }], "ON_DEMAND") });
      }, 50);
    };
    const syncResult = await callTool(token, "sync_chat_history", { chat_id: LIA });
    expect(JSON.parse(syncResult.content[0]!.text)).toMatchObject({ status: "synced" });

    const rows = await waitForLogs(5);
    expect(rows).toHaveLength(5);
    const byTool = Object.fromEntries(rows.map((r) => [r.tool_name, r]));

    for (const row of rows) {
      expect(row.user_id).toBe(user.id);
      expect(row.client_id).toBe(clientId);
      expect(row.client_name).toBe(CLIENT_NAME);
      expect(row.retention_hours).toBe(6);
      expect(row.latency_ms).toBeGreaterThanOrEqual(0);
      expect(row.error_code).toBeNull();
    }
    expect(byTool.list_chats).toMatchObject({ outcome: "ok", result_count: 2, is_group: null, sync_status: null });
    expect(byTool.get_messages).toMatchObject({ outcome: "ok", result_count: 1, is_group: true, sync_status: null });
    expect(byTool.search_messages).toMatchObject({ outcome: "ok", is_group: null, sync_status: null });
    expect(byTool.search_messages!.result_count).toBeGreaterThanOrEqual(2);
    expect(byTool.send_message).toMatchObject({ outcome: "ok", result_count: null, is_group: false, sync_status: null });
    expect(byTool.sync_chat_history).toMatchObject({ outcome: "ok", result_count: 1, is_group: false, sync_status: "synced" });

    assertNoSensitiveData(rows, [LIA, BOB, GROUP, "5511911111111", "5511922222222", "120363000000000001", "secreta", "NomeSecreto", "resposta"]);
  });

  it("registra empty quando não há resultados e pending quando o celular não responde", async () => {
    const user = await seedConnected("empty@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("lia-1", LIA)] }]));
    const { token } = await oauth("empty@example.com");

    await callTool(token, "search_messages", { query: "termo-inexistente-xyz" });
    vi.spyOn(ctx.store, "syncChatHistory").mockResolvedValue({ status: "pending", imported: 0, importedOlder: 0, anchorSource: "cache", messages: [], retentionHours: 24 } as never);
    await callTool(token, "sync_chat_history", { chat_id: LIA });

    const rows = await waitForLogs(2);
    const byTool = Object.fromEntries(rows.map((r) => [r.tool_name, r]));
    expect(byTool.search_messages).toMatchObject({ outcome: "empty", result_count: 0 });
    expect(byTool.sync_chat_history).toMatchObject({ outcome: "pending", sync_status: "pending", is_group: false });
    expect(byTool.list_chats).toBeUndefined();
    assertNoSensitiveData(rows, ["termo-inexistente", LIA]);
  });

  it("list_chats sem conversas liberadas registra empty", async () => {
    await seedConnected("nochat@example.com");
    const { token } = await oauth("nochat@example.com");
    await callTool(token, "list_chats", {});
    const rows = await waitForLogs(1);
    expect(rows[0]).toMatchObject({ tool_name: "list_chats", outcome: "empty", result_count: 0, retention_hours: 24 });
  });
});

describe("mcp_call_log: falhas normalizadas e privacidade", () => {
  it("permissão bloqueada registra blocked_permission com código curto, sem JID", async () => {
    const user = await seedConnected("blocked@example.com");
    await ctx.store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true });
    const { token } = await oauth("blocked@example.com");

    expect((await callTool(token, "get_messages", { chat_id: BOB })).isError).toBe(true);
    expect((await callTool(token, "sync_chat_history", { chat_id: BOB })).isError).toBe(true);
    expect((await callTool(token, "send_message", { chat_id: GROUP, text: "texto secreto bloqueado" })).isError).toBe(true);

    const rows = await waitForLogs(3);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ tool_name: "get_messages", outcome: "blocked_permission", error_code: "chat_blocked_or_missing", is_group: false });
    expect(rows[1]).toMatchObject({ tool_name: "sync_chat_history", outcome: "blocked_permission", error_code: "chat_blocked_or_missing", sync_status: "blocked" });
    expect(rows[2]).toMatchObject({ tool_name: "send_message", outcome: "blocked_permission", error_code: "send_not_allowed", is_group: true });
    assertNoSensitiveData(rows, [BOB, GROUP, "bloqueado", "secreto"]);
  });

  it("limite de destinatários registra rate_limited", async () => {
    const user = await seedConnected("rate@example.com");
    const { token } = await oauth("rate@example.com");
    const targets = [1, 2, 3, 4, 5, 6].map((n) => "551193333000" + n + "@s.whatsapp.net");
    for (const jid of targets) {
      await ctx.store.upsertChat(user.id, { jid, isGroup: false });
      await ctx.store.setChatPermission(user.id, jid, "reply");
    }
    for (const jid of targets.slice(0, 5)) {
      expect((await callTool(token, "send_message", { chat_id: jid, text: "promoção secreta igual" })).isError).toBeFalsy();
    }
    expect((await callTool(token, "send_message", { chat_id: targets[5]!, text: "promoção secreta igual" })).isError).toBe(true);

    const rows = await waitForLogs(6);
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.outcome === "ok")).toHaveLength(5);
    expect(rows[5]).toMatchObject({ tool_name: "send_message", outcome: "rate_limited", error_code: "recipient_limit", is_group: false });
    assertNoSensitiveData(rows, [...targets, "promoção", "Limite"]);
  });

  it("erro inesperado registra error/unexpected_error sem gravar a mensagem da exceção", async () => {
    const user = await seedConnected("boom@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("lia-1", LIA)] }]));
    const { token } = await oauth("boom@example.com");
    vi.spyOn(ctx.store, "searchMessages").mockRejectedValue(new Error("falha interna com " + LIA + " e busca senha-secreta"));
    await callTool(token, "search_messages", { query: "senha-secreta" }).catch(() => undefined);
    vi.spyOn(ctx.store, "listMessages").mockRejectedValue(new Error("erro do wuzapi para " + LIA));
    const read = await callTool(token, "get_messages", { chat_id: LIA });
    expect(read.isError).toBe(true);

    const rows = await waitForLogs(2);
    const byTool = Object.fromEntries(rows.map((r) => [r.tool_name, r]));
    expect(byTool.search_messages).toMatchObject({ outcome: "error", error_code: "unexpected_error" });
    expect(byTool.get_messages).toMatchObject({ outcome: "error", error_code: "tool_error", is_group: false });
    assertNoSensitiveData(rows, [LIA, "senha-secreta", "falha interna", "wuzapi"]);
  });

  it("falha ao gravar a telemetria nunca quebra nem rejeita a resposta da tool", async () => {
    const user = await seedConnected("logfail@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("lia-1", LIA)] }]));
    const { token } = await oauth("logfail@example.com");
    const spy = vi.spyOn(ctx.store, "logMcpCall").mockRejectedValue(new Error("banco fora"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const list = await callTool(token, "list_chats", {});
    expect(list.isError).toBeFalsy();
    expect(JSON.parse(list.content[0]!.text).chats).toHaveLength(1);
    const read = await callTool(token, "get_messages", { chat_id: LIA });
    expect(read.isError).toBeFalsy();
    await new Promise((r) => setTimeout(r, 100));
    expect(spy).toHaveBeenCalled();
    expect(await logs()).toHaveLength(0);
    for (const call of errors.mock.calls) expect(JSON.stringify(call)).not.toContain(LIA);

    // Tabela ausente (ex.: migração ainda não aplicada) também não afeta a tool.
    spy.mockRestore();
    await ctx.db.exec("DROP TABLE mcp_call_log");
    const again = await callTool(token, "list_chats", {});
    expect(again.isError).toBeFalsy();
    expect(JSON.parse(again.content[0]!.text).chats).toHaveLength(1);
  });
});

describe("mcp_call_log: retenção e exclusão", () => {
  it("pruneOldMcpCallLogs remove entradas além da retenção e mantém as recentes", async () => {
    const user = await seedConnected("prune@example.com");
    const insert = (daysAgo: number) => ctx.db.query(
      "INSERT INTO mcp_call_log (user_id, tool_name, outcome, latency_ms, created_at) VALUES ($1, 'list_chats', 'ok', 5, $2)",
      [user.id, new Date(Date.now() - daysAgo * 24 * HOUR).toISOString()],
    );
    await insert(120);
    await insert(91);
    await insert(89);
    await insert(0);
    expect(await ctx.store.pruneOldMcpCallLogs()).toBe(2);
    let rows = await logs();
    expect(rows).toHaveLength(2);

    await insert(10);
    // 10 e 89 dias atrás saem com retenção de 7 dias.
    expect(await ctx.store.pruneOldMcpCallLogs(7)).toBe(2);
    rows = await logs();
    expect(rows).toHaveLength(1);
  });

  it("desconectar e apagar tudo remove a telemetria da conta; apagar o usuário remove em cascata", async () => {
    const user = await seedConnected("wipe@example.com");
    const { token } = await oauth("wipe@example.com");
    await callTool(token, "list_chats", {});
    expect(await waitForLogs(1)).toHaveLength(1);
    await disconnectAndWipe(ctx.store, user.id);
    expect(await logs()).toHaveLength(0);

    await ctx.db.query(
      "INSERT INTO mcp_call_log (user_id, tool_name, outcome, latency_ms) VALUES ($1, 'list_chats', 'ok', 5)",
      [user.id],
    );
    await ctx.db.query("DELETE FROM users WHERE id = $1", [user.id]);
    expect(await logs()).toHaveLength(0);
  });
});
