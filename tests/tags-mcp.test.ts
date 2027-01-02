import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import type { ParsedMessage } from "../src/events.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import type { RateLimitOptions } from "../src/rate-limit.js";
import { Store } from "../src/store.js";
import {
  TAG_ERROR_ACTION_INVALID,
  TAG_ERROR_ADD_REMOVE_OVERLAP,
  TAG_ERROR_ASSISTANT_DISABLED,
  TAG_ERROR_CHAT_INVALID,
  TAG_ERROR_CHAT_TAGS_MISMATCH,
  TAG_ERROR_FILTER_INVALID,
  TAG_ERROR_IDENTIFIER,
  TAG_ERROR_INVALID_DATA,
  TAG_ERROR_MATCH_INVALID,
  TAG_ERROR_MATCH_WITHOUT_TAGS,
  TAG_ERROR_NO_CHATS,
  TAG_ERROR_NO_TAGS,
  TAG_ERROR_NOT_FOUND,
  TAG_ERROR_RATE_LIMIT,
  TAG_ERROR_TOO_MANY_MCP,
  TAG_ERROR_WEBHOOK_FILTER_DELETE,
  TAG_ERROR_WEBHOOK_FILTER_LINK,
} from "../src/tags.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const CHAT_A = "5511911111111@s.whatsapp.net";
const CHAT_B = "5511922222222@s.whatsapp.net";
const CHAT_C = "5511933333333@s.whatsapp.net";
const GROUP_A = "120363000000000099@g.us";
const LID_A = "300000000000001@lid";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
  server: Server;
  base: string;
  transcriber: { calls: number };
  clock: { now: number };
  rateLimit: RateLimitOptions;
}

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

let ctx: Ctx;
let phoneSeq = 0;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

beforeEach(async () => {
  phoneSeq = 0;
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const transcriber = { calls: 0 };
  const store = new Store(
    db,
    config,
    wuz,
    createTranscriber(config, async () => {
      transcriber.calls += 1;
      return "transcrição de teste";
    }),
    cache,
  );
  const clock = { now: Date.now() };
  const rateLimit: RateLimitOptions = { now: () => clock.now, limits: {} };
  const app = createApp({ config, store, auth: createTestAuth(), rateLimit });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, cache, server, base, transcriber, clock, rateLimit };
});

afterEach(async () => {
  vi.restoreAllMocks();
  ctx.server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function seedConnected(email: string, phone?: string) {
  const user = await ctx.store.ensureUser(email);
  const chosenPhone = phone ?? `55119${String(800000000 + phoneSeq++).padStart(9, "0")}`;
  await startPhonePairing(ctx.store, ctx.store.config, user.id, chosenPhone);
  await ctx.db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  return user;
}

async function seedChat(
  userId: string,
  jid: string,
  options: { isGroup?: boolean; name?: string; at?: Date } = {},
) {
  await ctx.store.upsertChat(userId, {
    jid,
    isGroup: options.isGroup ?? false,
    name: options.name ?? "Conversa " + jid.slice(0, 6),
    at: options.at ?? new Date(),
  });
}

async function seedChatDirect(
  userId: string,
  jid: string,
  options: { isGroup?: boolean; name?: string; at?: Date } = {},
) {
  await ctx.db.query(
    `INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at)
     VALUES ($1, $2, $3, $4, $5, 'read', $6)`,
    [
      userId,
      ctx.store.jidHash(jid),
      encryptText(ctx.store.config.messageEncryptionKey, jid),
      options.name ?? "Conversa",
      options.isGroup ?? false,
      (options.at ?? new Date()).toISOString(),
    ],
  );
}

async function createTag(userId: string, name: string, color?: string) {
  return (await ctx.store.createTag(userId, { name, ...(color ? { color } : {}) })).tag;
}

async function assign(userId: string, jids: string[], tagIds: string[]) {
  return ctx.store.assignChatTags(userId, { chatJids: jids, add: tagIds });
}

async function seedWebhookFilter(userId: string, tagIds: string[]) {
  const secret = encryptText(ctx.store.config.messageEncryptionKey, "whsec_test_secret");
  await ctx.db.query(
    "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING",
    [userId, "https://example.com/hook", secret],
  );
  for (const tagId of tagIds) {
    await ctx.db.query(
      "INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [userId, tagId],
    );
  }
}

async function seedAliasPair(userId: string, jidA: string, jidB: string) {
  const hashA = ctx.store.jidHash(jidA);
  const hashB = ctx.store.jidHash(jidB);
  await ctx.db.query(
    `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash)
     VALUES ($1, $2, $3), ($1, $3, $2)
     ON CONFLICT DO NOTHING`,
    [userId, hashA, hashB],
  );
}

async function ingestMessage(
  userId: string,
  input: {
    id: string;
    chatJid: string;
    altChatJid?: string;
    text?: string;
    sentAt?: Date;
    kind?: ParsedMessage["kind"];
    media?: Record<string, unknown> | null;
    isGroup?: boolean;
    senderJid?: string;
  },
) {
  const stored = await ctx.store.ingestParsed(userId, {
    waId: input.id,
    chatJid: input.chatJid,
    ...(input.altChatJid ? { altChatJid: input.altChatJid } : {}),
    senderJid: input.senderJid ?? input.chatJid,
    senderName: "Contato",
    fromMe: false,
    isGroup: input.isGroup ?? false,
    kind: input.kind ?? "text",
    text: input.text ?? "mensagem " + input.id,
    sentAt: input.sentAt ?? new Date(),
    media: (input.media ?? null) as never,
  });
  return stored;
}

async function tokenFor(
  userId: string,
  scope: string,
  options: { clientId?: string; clientName?: string } = {},
): Promise<string> {
  const token = "tok-" + Math.random().toString(36).slice(2) + "-" + Date.now();
  const clientId = options.clientId ?? "client-tags-test";
  if (options.clientName !== undefined) {
    await ctx.db.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       VALUES ($1, $2, '["http://localhost/callback"]')
       ON CONFLICT (client_id) DO UPDATE SET client_name = EXCLUDED.client_name`,
      [clientId, options.clientName],
    );
  }
  await ctx.db.query(
    `INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '1 day')`,
    [sha256Hex(token), sha256Hex(token + "-refresh"), clientId, userId, ctx.base + "/mcp", scope],
  );
  return token;
}

function parseRateLimitError(result: { content: Array<{ text: string }> }): { error: string; retry_after: number } {
  const body = JSON.parse(result.content[0]!.text) as { error: string; retry_after: number };
  expect(body.error).toBe(TAG_ERROR_RATE_LIMIT);
  expect(Number.isInteger(body.retry_after)).toBe(true);
  expect(body.retry_after).toBeGreaterThan(0);
  return body;
}

async function postPanelTag(email: string, fields: Record<string, string>) {
  const params = new URLSearchParams(fields);
  return fetch(`${ctx.base}/settings/tags`, {
    method: "POST",
    headers: {
      origin: new URL(ctx.base).origin,
      "content-type": "application/x-www-form-urlencoded",
      cookie: testAuthCookie(email),
    },
    body: params.toString(),
    redirect: "manual",
  });
}

async function postPanelTagUpdate(email: string, fields: Record<string, string>) {
  const params = new URLSearchParams(fields);
  return fetch(`${ctx.base}/settings/tags/update`, {
    method: "POST",
    headers: {
      origin: new URL(ctx.base).origin,
      "content-type": "application/x-www-form-urlencoded",
      cookie: testAuthCookie(email),
    },
    body: params.toString(),
    redirect: "manual",
  });
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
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
    result: { content: Array<{ type?: string; text: string }>; isError?: boolean };
  };
  return payload.result;
}

async function callJson(token: string, name: string, args: Record<string, unknown>) {
  const result = await callTool(token, name, args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]!.text) as Record<string, any>;
}

async function listTools(token: string) {
  const response = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as {
    result: { tools: Array<{ name: string; annotations?: Record<string, boolean>; inputSchema?: any; description?: string }> };
  };
  return payload.result.tools;
}

async function logs(): Promise<LogRow[]> {
  return (await ctx.db.query<LogRow>("SELECT * FROM mcp_call_log ORDER BY id")).rows;
}

async function waitForLogs(n: number): Promise<LogRow[]> {
  for (let i = 0; i < 100; i += 1) {
    const rows = await logs();
    if (rows.length >= n) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return logs();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return logs();
}

describe("list_tags", () => {
  it("conta só conversas legíveis, deduplica aliases LID/telefone, marca filtro do webhook e bloqueada=0", async () => {
    const user = await seedConnected("list-tags@example.com");
    const now = Date.now();
    await seedChat(user.id, CHAT_A, { at: new Date(now - 1000) });
    await seedChat(user.id, LID_A, { at: new Date(now - 2000) });
    await seedChat(user.id, CHAT_B, { at: new Date(now - 3000) });
    const familia = await createTag(user.id, "Família", "rose");
    const trabalho = await createTag(user.id, "Trabalho", "#0ea5e9");
    const bloqueada = await createTag(user.id, "Só bloqueada", "blue");
    await seedAliasPair(user.id, CHAT_A, LID_A);
    await assign(user.id, [CHAT_A], [familia.id]);
    await assign(user.id, [LID_A], [familia.id]);
    await assign(user.id, [CHAT_B], [bloqueada.id]);
    await ctx.store.setChatPermission(user.id, CHAT_B, "blocked");
    await seedWebhookFilter(user.id, [familia.id]);

    const tags = await ctx.store.listReadableTagsForMcp(user.id);
    expect(tags).toEqual([
      { tag_id: familia.id, name: "Família", color: "rose", chat_count: 1, used_in_webhook: true },
      { tag_id: bloqueada.id, name: "Só bloqueada", color: "blue", chat_count: 0, used_in_webhook: false },
      { tag_id: trabalho.id, name: "Trabalho", color: "#0EA5E9", chat_count: 0, used_in_webhook: false },
    ]);

    // Se qualquer alias conhecido estiver ilegível, a conversa não conta.
    await ctx.store.setChatPermission(user.id, LID_A, "blocked");
    const afterBlock = await ctx.store.listReadableTagsForMcp(user.id);
    expect(afterBlock.find((tag) => tag.tag_id === familia.id)?.chat_count).toBe(0);
  });

  it("expõe list_tags com anotações e exige whatsapp.read (legado mcp continua aceito)", async () => {
    const user = await seedConnected("list-tags-scope@example.com");
    await createTag(user.id, "Família", "green");

    const tools = await listTools(await tokenFor(user.id, "mcp whatsapp.read"));
    const listTags = tools.find((tool) => tool.name === "list_tags");
    expect(listTags).toBeTruthy();
    expect(listTags?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(listTags?.inputSchema?.properties ?? {}).toEqual({});
    for (const tool of tools.filter((item) => ["list_chats", "search_messages", "get_messages"].includes(item.name))) {
      expect(tool.inputSchema?.properties?.tags).toMatchObject({ type: "array", minItems: 1, maxItems: 8 });
      expect(tool.inputSchema?.properties?.tags_match).toMatchObject({ type: "string", enum: ["any", "all"] });
    }

    const readOnly = await callJson(await tokenFor(user.id, "mcp whatsapp.read"), "list_tags", {});
    expect(readOnly.tags).toHaveLength(1);
    expect(readOnly.tags[0]).toMatchObject({ name: "Família", color: "green", chat_count: 0 });

    const legacy = await callJson(await tokenFor(user.id, "mcp"), "list_tags", {});
    expect(legacy.tags).toHaveLength(1);

    const sendOnly = await callTool(await tokenFor(user.id, "mcp whatsapp.send"), "list_tags", {});
    expect(sendOnly.isError).toBe(true);
    expect(sendOnly.content[0]?.text).toBe("Escopo insuficiente: whatsapp.read é necessário.");
  });
});

describe("list_chats com tags", () => {
  it("inclui tags ordenadas, filtra any/all, devolve unknown_tags e mantém compatibilidade sem filtro", async () => {
    const user = await seedConnected("list-chats@example.com");
    const now = Date.now();
    await seedChat(user.id, CHAT_A, { at: new Date(now - 1000) });
    await seedChat(user.id, CHAT_B, { at: new Date(now - 2000) });
    await seedChat(user.id, CHAT_C, { at: new Date(now - 3000) });
    const familia = await createTag(user.id, "Família", "rose");
    const trabalho = await createTag(user.id, "Trabalho", "blue");
    await assign(user.id, [CHAT_A], [familia.id, trabalho.id]);
    await assign(user.id, [CHAT_B], [familia.id]);
    const token = await tokenFor(user.id, "mcp whatsapp.read");

    const plain = await callJson(token, "list_chats", {});
    expect(plain.unknown_tags).toBeUndefined();
    expect(plain.chats.map((chat: any) => chat.chat_id)).toEqual([CHAT_A, CHAT_B, CHAT_C]);
    expect(plain.chats.find((chat: any) => chat.chat_id === CHAT_A).tags).toEqual(["Família", "Trabalho"]);
    expect(plain.chats.find((chat: any) => chat.chat_id === CHAT_B).tags).toEqual(["Família"]);
    expect(plain.chats.find((chat: any) => chat.chat_id === CHAT_C).tags).toEqual([]);
    expect(plain.chats.find((chat: any) => chat.chat_id === CHAT_A)).toMatchObject({
      is_group: false,
      permission: "read",
      unread_or_cached_count: 0,
    });

    const any = await callJson(token, "list_chats", { tags: ["FAMÍLIA"] });
    expect(any.chats.map((chat: any) => chat.chat_id)).toEqual([CHAT_A, CHAT_B]);
    expect(any.unknown_tags).toBeUndefined();

    const all = await callJson(token, "list_chats", { tags: ["família", "TRABALHO"], tags_match: "all" });
    expect(all.chats.map((chat: any) => chat.chat_id)).toEqual([CHAT_A]);

    const anyUnknown = await callJson(token, "list_chats", { tags: ["Família", "Inexistente"] });
    expect(anyUnknown.chats.map((chat: any) => chat.chat_id)).toEqual([CHAT_A, CHAT_B]);
    expect(anyUnknown.unknown_tags).toEqual(["Inexistente"]);

    const allUnknown = await callJson(token, "list_chats", {
      tags: ["Família", "Inexistente"],
      tags_match: "all",
    });
    expect(allUnknown.chats).toEqual([]);
    expect(allUnknown.unknown_tags).toEqual(["Inexistente"]);

    // Tag desconhecida nunca cria tag.
    expect(await ctx.store.listTags(user.id)).toHaveLength(2);
  });

  it("encontra conversa marcada fora das 200 mais recentes e agrupa aliases escolhendo a legível mais recente", async () => {
    const user = await seedConnected("list-chats-200@example.com");
    const now = Date.now();
    for (let i = 0; i < 205; i += 1) {
      const jid = `55119${String(10000000 + i)}@s.whatsapp.net`;
      await seedChatDirect(user.id, jid, { at: new Date(now - i * 1000) });
    }
    const oldCrash = new Date(now - 400_000);
    await seedChat(user.id, CHAT_C, { at: oldCrash });
    const antiga = await createTag(user.id, "Antiga", "amber");
    await assign(user.id, [CHAT_C], [antiga.id]);
    const token = await tokenFor(user.id, "mcp whatsapp.read");
    expect((await ctx.store.readableChats(user.id)).map((chat) => chat.jid)).not.toContain(CHAT_C);

    const found = await callJson(token, "list_chats", { tags: ["antiga"] });
    expect(found.chats.map((chat: any) => chat.chat_id)).toEqual([CHAT_C]);
    expect(found.chats[0].tags).toEqual(["Antiga"]);

    // Aliases: duas linhas da mesma conversa viram uma, usando a mais recente.
    const lidUser = await seedConnected("list-chats-alias@example.com");
    const lidTag = await createTag(lidUser.id, "Família", "rose");
    await seedChat(lidUser.id, CHAT_A, { at: new Date(now - 50_000) });
    await seedChat(lidUser.id, LID_A, { at: new Date(now - 10_000) });
    await seedAliasPair(lidUser.id, CHAT_A, LID_A);
    await assign(lidUser.id, [CHAT_A], [lidTag.id]);
    await assign(lidUser.id, [LID_A], [lidTag.id]);
    const aliasToken = await tokenFor(lidUser.id, "mcp whatsapp.read");
    const aliasList = await callJson(aliasToken, "list_chats", { tags: ["família"] });
    expect(aliasList.chats).toHaveLength(1);
    expect(aliasList.chats[0].chat_id).toBe(LID_A);
    expect(aliasList.chats[0].tags).toEqual(["Família"]);

    // Com qualquer alias ilegível, a conversa some da consulta filtrada.
    await ctx.store.setChatPermission(lidUser.id, CHAT_A, "blocked");
    const afterBlock = await callJson(aliasToken, "list_chats", { tags: ["família"] });
    expect(afterBlock.chats).toEqual([]);
  });
});

describe("search_messages com tags", () => {
  it("aplica filtro antes do limite, busca aliases legíveis, omite alias ilegível e mantém hits sem campos extras", async () => {
    const user = await seedConnected("search-tags@example.com");
    const now = Date.now();
    await seedChat(user.id, CHAT_A, { at: new Date(now - 1000) });
    await seedChat(user.id, CHAT_B, { at: new Date(now - 2000) });
    const familia = await createTag(user.id, "Família", "rose");
    await assign(user.id, [CHAT_B], [familia.id]);
    await ingestMessage(user.id, {
      id: "h1",
      chatJid: CHAT_A,
      text: "agulha recente sem tag",
      sentAt: new Date(now - 1000),
    });
    await ingestMessage(user.id, {
      id: "h2",
      chatJid: CHAT_A,
      text: "outra agulha sem tag",
      sentAt: new Date(now - 900),
    });
    await ingestMessage(user.id, {
      id: "h3",
      chatJid: CHAT_B,
      text: "agulha com tag",
      sentAt: new Date(now - 3000),
    });
    const token = await tokenFor(user.id, "mcp whatsapp.read");

    const unfiltered = await callJson(token, "search_messages", { query: "agulha", limit: 1 });
    expect(unfiltered.hits.map((hit: any) => hit.id)).toEqual(["h2"]);

    const filtered = await callJson(token, "search_messages", {
      query: "agulha",
      limit: 1,
      tags: ["família"],
    });
    expect(filtered.hits.map((hit: any) => hit.id)).toEqual(["h3"]);
    expect(filtered.unknown_tags).toBeUndefined();
    expect(filtered.hits[0]).not.toHaveProperty("tags");
    expect(filtered.hits[0]).not.toHaveProperty("unknown_tags");

    const unknown = await callJson(token, "search_messages", {
      query: "agulha",
      tags: ["Família", "Desconhecida"],
    });
    expect(unknown.hits.map((hit: any) => hit.id)).toEqual(["h3"]);
    expect(unknown.unknown_tags).toEqual(["Desconhecida"]);

    const allUnknown = await callJson(token, "search_messages", {
      query: "agulha",
      tags: ["Família", "Desconhecida"],
      tags_match: "all",
    });
    expect(allUnknown.hits).toEqual([]);
    expect(allUnknown.unknown_tags).toEqual(["Desconhecida"]);

    // Mensagens de aliases legíveis da conversa entram na busca filtrada.
    const aliasUser = await seedConnected("search-alias@example.com");
    const aliasTag = await createTag(aliasUser.id, "Família", "rose");
    await seedChat(aliasUser.id, CHAT_A, { at: new Date(now - 20_000) });
    await seedChat(aliasUser.id, LID_A, { at: new Date(now - 10_000) });
    await seedAliasPair(aliasUser.id, CHAT_A, LID_A);
    await assign(aliasUser.id, [CHAT_A], [aliasTag.id]);
    await ingestMessage(aliasUser.id, {
      id: "alias-1",
      chatJid: LID_A,
      altChatJid: CHAT_A,
      text: "mensagem pelo alias lid",
      sentAt: new Date(now - 5000),
    });
    const aliasToken = await tokenFor(aliasUser.id, "mcp whatsapp.read");
    const aliasHits = await callJson(aliasToken, "search_messages", {
      query: "alias lid",
      tags: ["Família"],
    });
    expect(aliasHits.hits).toHaveLength(1);
    expect(aliasHits.hits[0].chat_id).toBe(LID_A);
    expect(aliasHits.hits[0]).not.toHaveProperty("tags");

    await ctx.store.setChatPermission(aliasUser.id, CHAT_A, "blocked");
    const afterBlock = await callJson(aliasToken, "search_messages", {
      query: "alias lid",
      tags: ["Família"],
    });
    expect(afterBlock.hits).toEqual([]);

    // Mensagem cacheada no alias não representante mantém o chat_id onde está guardada.
    const cachedAliasUser = await seedConnected("search-cached-alias@example.com");
    const cachedAliasTag = await createTag(cachedAliasUser.id, "Família", "rose");
    await seedChat(cachedAliasUser.id, CHAT_A, { at: new Date(now - 20_000) });
    await seedChat(cachedAliasUser.id, LID_A, { at: new Date(now - 10_000) });
    await seedAliasPair(cachedAliasUser.id, CHAT_A, LID_A);
    await assign(cachedAliasUser.id, [CHAT_A], [cachedAliasTag.id]);
    await ingestMessage(cachedAliasUser.id, {
      id: "cached-alias-1",
      chatJid: CHAT_A,
      altChatJid: LID_A,
      text: "mensagem cacheada no telefone",
      sentAt: new Date(now - 15_000),
    });
    const cachedAliasToken = await tokenFor(cachedAliasUser.id, "mcp whatsapp.read");
    const cachedHits = await callJson(cachedAliasToken, "search_messages", {
      query: "cacheada no telefone",
      tags: ["Família"],
    });
    expect(cachedHits.hits).toHaveLength(1);
    expect(cachedHits.hits[0].chat_id).toBe(CHAT_A);
    const cachedMessages = await callJson(cachedAliasToken, "get_messages", { chat_id: CHAT_A });
    expect(cachedMessages.messages.map((message: any) => message.id)).toContain("cached-alias-1");
  });

  it("encontra conversa fora das 200 recentes e explica vazio só pelo conjunto filtrado", async () => {
    const user = await seedConnected("search-200@example.com");
    const now = Date.now();
    for (let i = 0; i < 205; i += 1) {
      const jid = `55119${String(20000000 + i)}@s.whatsapp.net`;
      await seedChatDirect(user.id, jid, { at: new Date(now - i * 500) });
    }
    await seedChatDirect(user.id, CHAT_C, { at: new Date(now - 10 * 60_000) });
    const antiga = await createTag(user.id, "Antiga", "amber");
    await assign(user.id, [CHAT_C], [antiga.id]);
    await ingestMessage(user.id, {
      id: "old-hit",
      chatJid: CHAT_C,
      text: "agulha antiga fora do topo",
      sentAt: new Date(now - 10 * 60_000),
    });
    const token = await tokenFor(user.id, "mcp whatsapp.read");
    expect((await ctx.store.readableChats(user.id)).map((chat) => chat.jid)).not.toContain(CHAT_C);

    const hits = await callJson(token, "search_messages", {
      query: "agulha antiga",
      tags: ["Antiga"],
    });
    expect(hits.hits.map((hit: any) => hit.id)).toEqual(["old-hit"]);

    // Explicação vazia: sem filtro há mensagem em outra conversa (no_match);
    // com filtro, só a conversa marcada conta e ela está fora da retenção.
    const explainUser = await seedConnected("search-explain@example.com");
    const familia = await createTag(explainUser.id, "Família", "rose");
    await seedChat(explainUser.id, CHAT_A, { at: new Date(now - 48 * 3600_000) });
    await seedChat(explainUser.id, CHAT_B, { at: new Date(now - 1000) });
    await assign(explainUser.id, [CHAT_A], [familia.id]);
    await ingestMessage(explainUser.id, {
      id: "b-1",
      chatJid: CHAT_B,
      text: "conteúdo qualquer",
      sentAt: new Date(now - 1000),
    });
    const explainToken = await tokenFor(explainUser.id, "mcp whatsapp.read");
    const withoutFilter = await callJson(explainToken, "search_messages", { query: "inexistente" });
    expect(withoutFilter.hits).toEqual([]);
    expect(withoutFilter.empty_reason).toBe("no_match");

    const withFilter = await callJson(explainToken, "search_messages", {
      query: "inexistente",
      tags: ["Família"],
    });
    expect(withFilter.hits).toEqual([]);
    expect(withFilter.empty_reason).toBe("outside_retention");
    expect(withFilter.empty_reason).not.toBe("no_match");
  });
});

describe("get_messages com tags", () => {
  it("retorna tags na raiz, aceita filtro e rejeita quando não corresponde", async () => {
    const user = await seedConnected("read-tags@example.com");
    await seedChat(user.id, CHAT_A);
    const familia = await createTag(user.id, "Família", "rose");
    const trabalho = await createTag(user.id, "Trabalho", "blue");
    await assign(user.id, [CHAT_A], [trabalho.id, familia.id]);
    await ingestMessage(user.id, { id: "m1", chatJid: CHAT_A, text: "oi com tags" });
    const token = await tokenFor(user.id, "mcp whatsapp.read");

    const ok = await callJson(token, "get_messages", { chat_id: CHAT_A });
    expect(ok.tags).toEqual(["Família", "Trabalho"]);
    expect(ok.messages.map((message: any) => message.id)).toEqual(["m1"]);

    const any = await callJson(token, "get_messages", { chat_id: CHAT_A, tags: ["FAMÍLIA"] });
    expect(any.tags).toEqual(["Família", "Trabalho"]);
    expect(any.messages.map((message: any) => message.id)).toEqual(["m1"]);

    const all = await callJson(token, "get_messages", {
      chat_id: CHAT_A,
      tags: ["família", "trabalho"],
      tags_match: "all",
    });
    expect(all.messages).toHaveLength(1);

    await createTag(user.id, "Outra", "green");
    const missing = await callTool(token, "get_messages", {
      chat_id: CHAT_A,
      tags: ["Outra"],
    });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toBe(TAG_ERROR_CHAT_TAGS_MISMATCH);

    const unknown = await callTool(token, "get_messages", {
      chat_id: CHAT_A,
      tags: ["NãoExiste"],
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]?.text).toBe(TAG_ERROR_CHAT_TAGS_MISMATCH);
  });

  it("verifica permissão antes das tags e não lê cache, não chama WuzAPI nem transcreve quando não casa", async () => {
    const user = await seedConnected("read-order@example.com");
    await seedChat(user.id, CHAT_A);
    const familia = await createTag(user.id, "Família", "rose");
    await createTag(user.id, "Trabalho", "blue");
    await assign(user.id, [CHAT_A], [familia.id]);
    await ingestMessage(user.id, {
      id: "audio-1",
      chatJid: CHAT_A,
      kind: "audio",
      text: "[áudio]",
      media: { url: "https://example.invalid/a", mediaKey: "k", mimetype: "audio/ogg" },
    });
    const token = await tokenFor(user.id, "mcp whatsapp.read");

    const listChatSpy = vi.spyOn(ctx.store.messages, "listChat");
    const mismatch = await callTool(token, "get_messages", {
      chat_id: CHAT_A,
      tags: ["Trabalho"],
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content[0]?.text).toBe(TAG_ERROR_CHAT_TAGS_MISMATCH);
    expect(listChatSpy).not.toHaveBeenCalled();
    expect(ctx.wuz.downloads).toBe(0);
    expect(ctx.transcriber.calls).toBe(0);
    expect(ctx.wuz.listContactsCalls).toBe(0);
    expect(ctx.wuz.getLidCalls).toHaveLength(0);

    await seedChat(user.id, CHAT_B);
    await ctx.store.setChatPermission(user.id, CHAT_B, "blocked");
    const blocked = await callTool(token, "get_messages", {
      chat_id: CHAT_B,
      tags: ["Família"],
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toBe("Chat bloqueado ou inexistente.");

    const blockedBadMatch = await callTool(token, "get_messages", {
      chat_id: CHAT_B,
      tags: ["Família"],
      tags_match: "invalid",
    });
    expect(blockedBadMatch.isError).toBe(true);
    expect(blockedBadMatch.content[0]?.text).toBe("Chat bloqueado ou inexistente.");
  });
});

describe("validações de tags no MCP", () => {
  it("usa mensagens exatas para tags vazias, nulas, tipos errados, ausência e tags_match inválido", async () => {
    const user = await seedConnected("validate-tags@example.com");
    await seedChat(user.id, CHAT_A);
    const familia = await createTag(user.id, "Família", "rose");
    await assign(user.id, [CHAT_A], [familia.id]);
    await ingestMessage(user.id, { id: "v1", chatJid: CHAT_A, text: "oi" });
    const token = await tokenFor(user.id, "mcp whatsapp.read");

    const invalidTags: Array<Record<string, unknown>> = [
      { tags: [] },
      { tags: null },
      { tags: "Família" },
      { tags: ["Família", 2] },
      { tags: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] },
    ];
    for (const args of invalidTags) {
      const listResult = await callTool(token, "list_chats", args);
      expect(listResult.isError, JSON.stringify(args)).toBe(true);
      expect(listResult.content[0]?.text, JSON.stringify(args)).toBe(TAG_ERROR_FILTER_INVALID);

      const searchResult = await callTool(token, "search_messages", { query: "oi", ...args });
      expect(searchResult.isError, JSON.stringify(args)).toBe(true);
      expect(searchResult.content[0]?.text, JSON.stringify(args)).toBe(TAG_ERROR_FILTER_INVALID);

      const readResult = await callTool(token, "get_messages", { chat_id: CHAT_A, ...args });
      expect(readResult.isError, JSON.stringify(args)).toBe(true);
      expect(readResult.content[0]?.text, JSON.stringify(args)).toBe(TAG_ERROR_FILTER_INVALID);
    }

    for (const [tool, baseArgs] of [
      ["list_chats", {}],
      ["search_messages", { query: "oi" }],
      ["get_messages", { chat_id: CHAT_A }],
    ] as const) {
      const withoutTags = await callTool(token, tool, { ...baseArgs, tags_match: "any" });
      expect(withoutTags.isError, tool).toBe(true);
      expect(withoutTags.content[0]?.text, tool).toBe(TAG_ERROR_MATCH_WITHOUT_TAGS);

      const badMatch = await callTool(token, tool, { ...baseArgs, tags: ["Família"], tags_match: "some" });
      expect(badMatch.isError, tool).toBe(true);
      expect(badMatch.content[0]?.text, tool).toBe(TAG_ERROR_MATCH_INVALID);

      const nullMatch = await callTool(token, tool, { ...baseArgs, tags: ["Família"], tags_match: null });
      expect(nullMatch.isError, tool).toBe(true);
      expect(nullMatch.content[0]?.text, tool).toBe(TAG_ERROR_MATCH_INVALID);
    }
  });
});

describe("telemetria MCP de tags", () => {
  it("registra list_tags e erros de tag sem gravar nomes de tags nem JIDs", async () => {
    const user = await seedConnected("telemetry-tags@example.com");
    await seedChat(user.id, CHAT_A);
    const segredo = await createTag(user.id, "TagSegredo", "rose");
    await createTag(user.id, "TagOutra", "blue");
    await assign(user.id, [CHAT_A], [segredo.id]);
    await ingestMessage(user.id, { id: "t1", chatJid: CHAT_A, text: "mensagem" });
    const token = await tokenFor(user.id, "mcp whatsapp.read");

    expect((await callTool(token, "list_tags", {})).isError).toBeFalsy();
    expect((await callTool(token, "list_chats", { tags: ["TagSegredo"] })).isError).toBeFalsy();
    const mismatch = await callTool(token, "get_messages", { chat_id: CHAT_A, tags: ["TagOutra"] });
    expect(mismatch.isError).toBe(true);
    const invalid = await callTool(token, "search_messages", { query: "mensagem", tags: ["TagSecretaInexistente", "TagOutra"], tags_match: "por" });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toBe("tags_match deve ser any ou all.");
    const invalidFilter = await callTool(token, "list_chats", { tags: [] });
    expect(invalidFilter.isError).toBe(true);

    const rows = await waitForLogs(5);
    expect(rows).toHaveLength(5);
    const byTool = Object.fromEntries(rows.map((row) => [row.tool_name, row]));
    expect(byTool.list_tags).toMatchObject({ outcome: "ok", result_count: 2, error_code: null });
    expect(byTool.get_messages).toMatchObject({ outcome: "error", error_code: "tag_chat_mismatch" });
    expect(byTool.search_messages).toMatchObject({ outcome: "error", error_code: "tag_match_invalid" });
    const listChatsRows = rows.filter((row) => row.tool_name === "list_chats");
    expect(listChatsRows[0]).toMatchObject({ outcome: "ok", result_count: 1, error_code: null });
    expect(listChatsRows[1]).toMatchObject({ outcome: "error", error_code: "tag_filter_invalid" });

    const dump = JSON.stringify(rows);
    for (const secret of ["TagSegredo", "TagOutra", "TagSecretaInexistente", CHAT_A, "5511911111111", "mensagem"]) {
      expect(dump).not.toContain(secret);
    }
    expect(dump).not.toMatch(/@(s\.whatsapp\.net|g\.us|lid|broadcast)/);
    expect(dump).not.toMatch(/\b\d{8,}\b/);
  });
});

describe("manage_tags", () => {
  it("expõe anotações fixas, cria de forma idempotente, renomeia e recorre com mensagens exatas", async () => {
    const user = await seedConnected("manage-tags@example.com");
    const clientId = "client-manage-tags";
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId,
      clientName: "Assistente Tags",
    });

    const tools = await listTools(token);
    const manage = tools.find((tool) => tool.name === "manage_tags");
    expect(manage?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(manage?.inputSchema?.properties?.action).toMatchObject({
      type: "string",
      enum: ["create", "rename", "recolor", "delete"],
    });

    const created = await callJson(token, "manage_tags", { action: "create", name: "Família", color: "rose" });
    expect(created).toEqual({
      ok: true,
      created: true,
      tag: { tag_id: expect.any(String), name: "Família", color: "rose" },
    });
    const tagId = created.tag.tag_id as string;
    expect((await ctx.store.listTags(user.id))[0]).toMatchObject({
      id: tagId,
      name: "Família",
      color_key: "rose",
      created_by: "assistant",
      created_by_client_name: "Assistente Tags",
    });
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "create",
      changed_count: 1,
      client_name: "Assistente Tags",
    });

    const repeated = await callJson(token, "manage_tags", { action: "create", name: "família" });
    expect(repeated).toEqual({
      ok: true,
      created: false,
      tag: { tag_id: tagId, name: "Família", color: "rose" },
    });
    expect(repeated.note).toBeUndefined();
    expect(await ctx.store.listTags(user.id)).toHaveLength(1);

    const mismatch = await callJson(token, "manage_tags", { action: "create", name: "FAMÍLIA", color: "blue" });
    expect(mismatch).toMatchObject({
      ok: true,
      created: false,
      tag: { tag_id: tagId, name: "Família", color: "rose" },
    });
    expect(mismatch.note).toContain("recolor");

    const hex = await callJson(token, "manage_tags", { action: "create", name: "Trabalho", color: "#0ea5e9" });
    expect(hex.tag).toMatchObject({ name: "Trabalho", color: "#0EA5E9" });

    const renamedById = await callJson(token, "manage_tags", {
      action: "rename",
      tag_id: tagId,
      new_name: "Casa",
    });
    expect(renamedById).toEqual({
      ok: true,
      changed: true,
      tag: { tag_id: tagId, name: "Casa", color: "rose" },
    });
    const renamedSame = await callJson(token, "manage_tags", {
      action: "rename",
      tag_id: tagId,
      new_name: "Casa",
    });
    expect(renamedSame).toMatchObject({ ok: true, changed: false });
    const renamedByName = await callJson(token, "manage_tags", {
      action: "rename",
      name: "casa",
      new_name: "Lar",
    });
    expect(renamedByName.tag.name).toBe("Lar");
    const caseOnly = await callJson(token, "manage_tags", {
      action: "rename",
      tag_id: tagId,
      new_name: "LAR",
    });
    expect(caseOnly).toMatchObject({ ok: true, changed: true });
    expect(caseOnly.tag.name).toBe("LAR");

    const conflict = await callTool(token, "manage_tags", {
      action: "rename",
      tag_id: tagId,
      new_name: "Trabalho",
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.content[0]?.text).toBe("Já existe uma tag com esse nome.");

    for (const args of [
      { action: "rename", new_name: "X" },
      { action: "rename", tag_id: tagId, name: "LAR", new_name: "X" },
      { action: "rename", tag_id: "", name: "Foo", new_name: "X" },
      { action: "recolor", color: "blue" },
    ]) {
      const result = await callTool(token, "manage_tags", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe("Informe tag_id ou name, apenas um dos dois.");
    }
    const emptyIdWithName = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: "",
      name: "Foo",
      confirm: true,
    });
    expect(emptyIdWithName.isError).toBe(true);
    expect(emptyIdWithName.content[0]?.text).toBe(TAG_ERROR_IDENTIFIER);

    const recolored = await callJson(token, "manage_tags", {
      action: "recolor",
      tag_id: tagId,
      color: "blue",
    });
    expect(recolored).toEqual({
      ok: true,
      changed: true,
      tag: { tag_id: tagId, name: "LAR", color: "blue" },
    });
    const recoloredSame = await callJson(token, "manage_tags", {
      action: "recolor",
      name: "lar",
      color: "blue",
    });
    expect(recoloredSame).toMatchObject({ ok: true, changed: false });
    const noColor = await callTool(token, "manage_tags", { action: "recolor", tag_id: tagId });
    expect(noColor.isError).toBe(true);
    expect(noColor.content[0]?.text).toBe("Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.");

    for (const args of [{}, { action: "remove", tag_id: tagId }]) {
      const result = await callTool(token, "manage_tags", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(TAG_ERROR_ACTION_INVALID);
    }
    const extra = await callTool(token, "manage_tags", {
      action: "create",
      name: "Extra",
      confirm: true,
    });
    expect(extra.isError).toBe(true);
    expect(extra.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);
    const wrongType = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: tagId,
      confirm: "true",
    });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);
    const wrongNameType = await callTool(token, "manage_tags", {
      action: "create",
      name: 123,
    });
    expect(wrongNameType.isError).toBe(true);
    expect(wrongNameType.content[0]?.text).toBe("O nome da tag é inválido.");

    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "recolor",
      changed_count: 1,
      client_name: "Assistente Tags",
    });
  });

  it("confirma exclusão, recusa tag no filtro do webhook, conta só conversas legíveis e limita 10 exclusões por hora", async () => {
    const user = await seedConnected("delete-tags@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, CHAT_B);
    await seedChat(user.id, CHAT_C);
    await ctx.store.setChatPermission(user.id, CHAT_C, "blocked");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId: "client-delete-tags",
      clientName: "Assistente Exclusão",
    });
    const familia = await createTag(user.id, "Família", "rose");
    await assign(user.id, [CHAT_A, CHAT_B, CHAT_C], [familia.id]);

    const preview = await callJson(token, "manage_tags", { action: "delete", tag_id: familia.id });
    expect(preview).toEqual({
      ok: true,
      deleted: false,
      confirmation_required: true,
      affected_chats: 2,
      message: "Excluir esta tag remove seus vínculos. Confirme somente se o usuário pediu a exclusão.",
    });
    expect(await ctx.store.listTags(user.id)).toHaveLength(1);

    // Sem confirmar não consome a cota de exclusões.
    for (let i = 0; i < 10; i += 1) {
      const repeat = await callJson(token, "manage_tags", { action: "delete", name: "família" });
      expect(repeat.confirmation_required).toBe(true);
    }
    expect(await ctx.store.getAssistantTagActivity(user.id)).toBeNull();

    const missing = await callJson(token, "manage_tags", {
      action: "delete",
      tag_id: "nao-existe",
      confirm: true,
    });
    expect(missing).toEqual({ ok: true, deleted: false });
    const missingByName = await callJson(token, "manage_tags", { action: "delete", name: "Inexistente" });
    expect(missingByName).toEqual({ ok: true, deleted: false });

    const deleted = await callJson(token, "manage_tags", { action: "delete", tag_id: familia.id, confirm: true });
    expect(deleted).toEqual({ ok: true, deleted: true });
    expect(await ctx.store.listTags(user.id)).toHaveLength(0);
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "delete",
      changed_count: 1,
      client_name: "Assistente Exclusão",
    });
    const deletedAgain = await callJson(token, "manage_tags", {
      action: "delete",
      tag_id: familia.id,
      confirm: true,
    });
    expect(deletedAgain).toEqual({ ok: true, deleted: false });

    // Tag usada no filtro do webhook é recusada com ou sem confirmação.
    const protectedTag = await createTag(user.id, "Avisos", "amber");
    await seedWebhookFilter(user.id, [protectedTag.id]);
    for (const args of [
      { action: "delete", tag_id: protectedTag.id },
      { action: "delete", tag_id: protectedTag.id, confirm: true },
      { action: "delete", name: "avisos", confirm: true },
    ]) {
      const result = await callTool(token, "manage_tags", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_DELETE);
    }
    await ctx.db.query("UPDATE outbound_webhooks SET allow_assistant_tag_changes = TRUE WHERE user_id = $1", [user.id]);
    const stillProtected = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: protectedTag.id,
      confirm: true,
    });
    expect(stillProtected.isError).toBe(true);
    expect(stillProtected.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_DELETE);
    expect((await ctx.store.listTags(user.id)).map((tag) => tag.id)).toContain(protectedTag.id);
  });

  it("limita a 10 exclusões efetivas por hora sem consumir cota em falhas e libera após a janela", async () => {
    const user = await seedConnected("delete-quota@example.com");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");
    const tags = [];
    for (let i = 0; i < 11; i += 1) {
      tags.push(await createTag(user.id, `Excluir ${i}`, "slate"));
    }
    for (let i = 0; i < 9; i += 1) {
      const result = await callJson(token, "manage_tags", {
        action: "delete",
        tag_id: tags[i]!.id,
        confirm: true,
      });
      expect(result).toEqual({ ok: true, deleted: true });
    }
    // Prévia sem confirmação e tag inexistente não gastam a cota.
    await callJson(token, "manage_tags", { action: "delete", tag_id: tags[9]!.id });
    await callJson(token, "manage_tags", { action: "delete", tag_id: "nao-existe", confirm: true });
    expect(
      await callJson(token, "manage_tags", { action: "delete", tag_id: tags[9]!.id, confirm: true }),
    ).toEqual({ ok: true, deleted: true });

    const limited = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: tags[10]!.id,
      confirm: true,
    });
    expect(limited.isError).toBe(true);
    parseRateLimitError(limited);
    expect((await ctx.store.listTags(user.id)).map((tag) => tag.id)).toContain(tags[10]!.id);

    // Com a cota de exclusões esgotada, a checagem barra antes de consultar o banco.
    const missing = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: "continua-nao-existe",
      confirm: true,
    });
    expect(missing.isError).toBe(true);
    parseRateLimitError(missing);

    ctx.clock.now += 60 * 60 * 1000 + 1;
    const afterWindow = await callJson(token, "manage_tags", {
      action: "delete",
      tag_id: tags[10]!.id,
      confirm: true,
    });
    expect(afterWindow).toEqual({ ok: true, deleted: true });
  });

  it("serializa exclusões concorrentes confirmadas do mesmo tag_id e conta só uma na cota", async () => {
    const user = await seedConnected("delete-concurrent@example.com");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");
    const target = await createTag(user.id, "Alvo Concorrente", "rose");
    const extras = [];
    for (let i = 0; i < 10; i += 1) {
      extras.push(await createTag(user.id, `Extra ${i}`, "slate"));
    }

    const [first, second] = await Promise.all([
      callTool(token, "manage_tags", { action: "delete", tag_id: target.id, confirm: true }),
      callTool(token, "manage_tags", { action: "delete", tag_id: target.id, confirm: true }),
    ]);
    expect(first!.isError).toBeFalsy();
    expect(second!.isError).toBeFalsy();
    const deletedFlags = [first!, second!]
      .map((result) => (JSON.parse(result.content[0]!.text) as { deleted: boolean }).deleted)
      .sort();
    expect(deletedFlags).toEqual([false, true]);
    expect(await ctx.store.listTags(user.id)).not.toContainEqual(expect.objectContaining({ id: target.id }));

    // Apenas 1 unidade foi consumida: restam 9 exclusões até o limite de 10/h.
    for (let i = 0; i < 9; i += 1) {
      expect(
        await callJson(token, "manage_tags", { action: "delete", tag_id: extras[i]!.id, confirm: true }),
      ).toEqual({ ok: true, deleted: true });
    }
    const limited = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: extras[9]!.id,
      confirm: true,
    });
    expect(limited.isError).toBe(true);
    parseRateLimitError(limited);
    expect((await ctx.store.listTags(user.id)).map((tag) => tag.id)).toContain(extras[9]!.id);
  });

  it("não consome cota e não vaza erro bruto quando store.deleteTag falha", async () => {
    const user = await seedConnected("delete-failure@example.com");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId: "client-delete-failure",
      clientName: "Assistente Falha",
    });
    const target = await createTag(user.id, "TagFalhaSecreta", "rose");
    const extras = [];
    for (let i = 0; i < 10; i += 1) {
      extras.push(await createTag(user.id, `Saudável ${i}`, "slate"));
    }
    const rawError = "segredo-bruto-do-postgres-TagFalhaSecreta";
    vi.spyOn(ctx.store, "deleteTag").mockRejectedValueOnce(new Error(rawError));

    const failed = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: target.id,
      confirm: true,
    });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]?.text).toBe("Não foi possível atualizar as tags agora. Tente novamente em instantes.");
    expect(failed.content[0]?.text).not.toContain(rawError);

    const rows = await waitForLogs(1);
    const failureRow = rows.find((row) => row.tool_name === "manage_tags");
    expect(failureRow).toMatchObject({
      outcome: "error",
      error_code: "tag_internal",
      client_id: "client-delete-failure",
      client_name: "Assistente Falha",
    });
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(rawError);
    expect(dump).not.toContain("TagFalhaSecreta");

    // A falha não gastou cota: as 10 exclusões seguintes cabem na janela.
    for (const extra of extras) {
      expect(
        await callJson(token, "manage_tags", { action: "delete", tag_id: extra.id, confirm: true }),
      ).toEqual({ ok: true, deleted: true });
    }
    const limited = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: target.id,
      confirm: true,
    });
    expect(limited.isError).toBe(true);
    parseRateLimitError(limited);
  });

  it("não zera a nova janela de exclusão quando uma operação cruza o resetAt", async () => {
    const user = await seedConnected("delete-window-reset@example.com");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");
    const tags = [];
    for (let i = 0; i < 12; i += 1) {
      tags.push(await createTag(user.id, `Janela ${i}`, "slate"));
    }
    const start = ctx.clock.now;
    const resetAt = start + 60 * 60_000;
    expect(
      await callJson(token, "manage_tags", { action: "delete", tag_id: tags[0]!.id, confirm: true }),
    ).toEqual({ ok: true, deleted: true });

    ctx.clock.now = resetAt - 1_000;
    const originalDelete = ctx.store.deleteTag.bind(ctx.store);
    vi.spyOn(ctx.store, "deleteTag").mockImplementationOnce(async (...args) => {
      const result = await originalDelete(...args);
      ctx.clock.now = resetAt + 1;
      return result;
    });
    expect(
      await callJson(token, "manage_tags", { action: "delete", tag_id: tags[1]!.id, confirm: true }),
    ).toEqual({ ok: true, deleted: true });

    // A operação que cruzou o resetAt conta na janela nova (1/10).
    for (let i = 0; i < 9; i += 1) {
      expect(
        await callJson(token, "manage_tags", { action: "delete", tag_id: tags[i + 2]!.id, confirm: true }),
      ).toEqual({ ok: true, deleted: true });
    }
    const limited = await callTool(token, "manage_tags", {
      action: "delete",
      tag_id: tags[11]!.id,
      confirm: true,
    });
    expect(limited.isError).toBe(true);
    parseRateLimitError(limited);
    expect((await ctx.store.listTags(user.id)).map((tag) => tag.id)).toContain(tags[11]!.id);
  });
});

describe("tag_chats", () => {
  it("aplica lote em contatos e grupos, é idempotente, remove e valida entradas", async () => {
    const user = await seedConnected("tag-chats@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, CHAT_B);
    await seedChat(user.id, GROUP_A, { isGroup: true, name: "Grupo" });
    const clientId = "client-tag-chats";
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId,
      clientName: "Assistente Lote",
    });
    const tools = await listTools(token);
    const tagChats = tools.find((tool) => tool.name === "tag_chats");
    expect(tagChats?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tagChats?.inputSchema?.properties?.chat_ids).toMatchObject({
      type: "array",
      minItems: 1,
      maxItems: 20,
    });
    expect(tagChats?.inputSchema?.properties?.add).toMatchObject({ maxItems: 8 });
    expect(tagChats?.inputSchema?.properties?.remove).toMatchObject({ maxItems: 40 });

    const familia = await createTag(user.id, "Família", "rose");
    await createTag(user.id, "Trabalho", "blue");

    const added = await callJson(token, "tag_chats", {
      chat_ids: [CHAT_A, CHAT_B, GROUP_A],
      add: ["família"],
    });
    expect(added).toEqual({ ok: true, updated: 3, unchanged: 0, added_links: 3, removed_links: 0 });
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((tag) => tag.id)).toEqual([familia.id]);
    expect((await ctx.store.getChatTags(user.id, GROUP_A)).map((tag) => tag.id)).toEqual([familia.id]);
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "assign",
      changed_count: 3,
      client_name: "Assistente Lote",
    });

    const repeated = await callJson(token, "tag_chats", {
      chat_ids: [GROUP_A, CHAT_B, CHAT_A],
      add: ["FAMÍLIA"],
    });
    expect(repeated).toEqual({ ok: true, updated: 0, unchanged: 3, added_links: 0, removed_links: 0 });

    const mixed = await callJson(token, "tag_chats", {
      chat_ids: [CHAT_A, CHAT_B],
      add: ["Trabalho"],
      remove: ["família"],
    });
    expect(mixed).toEqual({ ok: true, updated: 2, unchanged: 0, added_links: 2, removed_links: 2 });
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((tag) => tag.name).sort()).toEqual(["Trabalho"]);
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "update_links",
      changed_count: 2,
      client_name: "Assistente Lote",
    });

    const unknown = await callTool(token, "tag_chats", { chat_ids: [CHAT_A], add: ["NaoExiste"] });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]?.text).toBe(TAG_ERROR_NOT_FOUND);
    expect(await ctx.store.listTags(user.id)).toHaveLength(2);

    const overlap = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["Família"],
      remove: ["família"],
    });
    expect(overlap.isError).toBe(true);
    expect(overlap.content[0]?.text).toBe(TAG_ERROR_ADD_REMOVE_OVERLAP);

    const noTags = await callTool(token, "tag_chats", { chat_ids: [CHAT_A] });
    expect(noTags.isError).toBe(true);
    expect(noTags.content[0]?.text).toBe(TAG_ERROR_NO_TAGS);

    const noChats = await callTool(token, "tag_chats", { chat_ids: [], add: ["Família"] });
    expect(noChats.isError).toBe(true);
    expect(noChats.content[0]?.text).toBe(TAG_ERROR_NO_CHATS);

    const tooMany = await callTool(token, "tag_chats", {
      chat_ids: Array.from({ length: 21 }, (_, index) => `551191111${String(index).padStart(4, "0")}@s.whatsapp.net`),
      add: ["Família"],
    });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0]?.text).toBe(TAG_ERROR_TOO_MANY_MCP);

    const extraField = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["Família"],
      client_name: "Outro assistente",
    });
    expect(extraField.isError).toBe(true);
    expect(extraField.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);

    const wrongType = await callTool(token, "tag_chats", {
      chat_ids: "5511911111111@s.whatsapp.net",
      add: ["Família"],
    });
    expect(wrongType.isError).toBe(true);
    expect(wrongType.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);

    const tooManyAdd = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: Array.from({ length: 9 }, (_, index) => `Tag ${index}`),
    });
    expect(tooManyAdd.isError).toBe(true);
    expect(tooManyAdd.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);

    const emptyItem = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A, "  "],
      add: ["Família"],
    });
    expect(emptyItem.isError).toBe(true);
    expect(emptyItem.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);
  });

  it("deduplica aliases e recusa lote inteiro com conversa bloqueada, inexistente ou de outra conta", async () => {
    const user = await seedConnected("tag-chats-batch@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, LID_A);
    await seedAliasPair(user.id, CHAT_A, LID_A);
    await seedChat(user.id, CHAT_B);
    await ctx.store.setChatPermission(user.id, CHAT_B, "blocked");
    const other = await seedConnected("tag-chats-other@example.com");
    await seedChat(other.id, CHAT_C);
    const tag = await createTag(user.id, "Família", "rose");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");

    const alias = await callJson(token, "tag_chats", {
      chat_ids: [CHAT_A, LID_A],
      add: ["Família"],
    });
    expect(alias).toEqual({ ok: true, updated: 1, unchanged: 0, added_links: 1, removed_links: 0 });
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((item) => item.id)).toEqual([tag.id]);

    for (const badChat of [CHAT_B, CHAT_C, "5511999999999@s.whatsapp.net"]) {
      const result = await callTool(token, "tag_chats", {
        chat_ids: [CHAT_A, badChat],
        remove: ["Família"],
      });
      expect(result.isError, badChat).toBe(true);
      expect(result.content[0]?.text, badChat).toBe(TAG_ERROR_CHAT_INVALID);
    }
    // Tudo ou nada: a conversa válida do lote inválido não foi alterada.
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((item) => item.id)).toEqual([tag.id]);
  });

  it("aceita chat_id com sufixo de dispositivo exatamente como list_chats devolve", async () => {
    const user = await seedConnected("tag-chats-device@example.com");
    const deviceJid = "5511944444444:12@s.whatsapp.net";
    await seedChatDirect(user.id, deviceJid, { name: "Contato Dispositivo" });
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");
    const tag = await createTag(user.id, "Dispositivo", "blue");

    const listed = await callJson(token, "list_chats", {});
    const chat = listed.chats.find((item: any) => item.chat_id === deviceJid);
    expect(chat).toBeDefined();

    const added = await callJson(token, "tag_chats", {
      chat_ids: [deviceJid],
      add: ["Dispositivo"],
    });
    expect(added).toEqual({ ok: true, updated: 1, unchanged: 0, added_links: 1, removed_links: 0 });
    expect((await ctx.store.getChatTags(user.id, deviceJid)).map((item) => item.id)).toEqual([tag.id]);

    const removed = await callJson(token, "tag_chats", {
      chat_ids: [deviceJid],
      remove: ["Dispositivo"],
    });
    expect(removed).toEqual({ ok: true, updated: 1, unchanged: 0, added_links: 0, removed_links: 1 });
  });

  it("protege tags do filtro do webhook salvo opção liberada e respeita assistant_tags_enabled", async () => {
    const user = await seedConnected("tag-chats-protected@example.com");
    await seedChat(user.id, CHAT_A);
    const filtered = await createTag(user.id, "Avisos", "amber");
    const other = await createTag(user.id, "Trabalho", "blue");
    await seedWebhookFilter(user.id, [filtered.id]);
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");

    const blockedAdd = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["Avisos"],
    });
    expect(blockedAdd.isError).toBe(true);
    expect(blockedAdd.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_LINK);

    await assign(user.id, [CHAT_A], [filtered.id]);
    const noopAdd = await callJson(token, "tag_chats", { chat_ids: [CHAT_A], add: ["Avisos"] });
    expect(noopAdd).toEqual({ ok: true, updated: 0, unchanged: 1, added_links: 0, removed_links: 0 });
    const blockedRemove = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A],
      remove: ["Avisos"],
    });
    expect(blockedRemove.isError).toBe(true);
    expect(blockedRemove.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_LINK);

    await ctx.db.query("UPDATE outbound_webhooks SET allow_assistant_tag_changes = TRUE WHERE user_id = $1", [user.id]);
    const allowedRemove = await callJson(token, "tag_chats", {
      chat_ids: [CHAT_A],
      remove: ["Avisos"],
    });
    expect(allowedRemove).toMatchObject({ ok: true, updated: 1, removed_links: 1 });
    const allowedAdd = await callJson(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["Avisos", "Trabalho"],
    });
    expect(allowedAdd).toMatchObject({ ok: true, updated: 1, added_links: 2 });
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((item) => item.id).sort()).toEqual(
      [filtered.id, other.id].sort(),
    );

    await ctx.store.setAssistantTagsEnabled(user.id, false);
    const disabledChats = await callTool(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["Trabalho"],
    });
    expect(disabledChats.isError).toBe(true);
    expect(disabledChats.content[0]?.text).toBe(TAG_ERROR_ASSISTANT_DISABLED);
    const disabledManage = await callTool(token, "manage_tags", { action: "create", name: "Nova" });
    expect(disabledManage.isError).toBe(true);
    expect(disabledManage.content[0]?.text).toBe(TAG_ERROR_ASSISTANT_DISABLED);
    const disabledDelete = await callTool(token, "manage_tags", { action: "delete", name: "Trabalho" });
    expect(disabledDelete.isError).toBe(true);
    expect(disabledDelete.content[0]?.text).toBe(TAG_ERROR_ASSISTANT_DISABLED);
  });
});

describe("autorização, limites e telemetria de escrita de tags", () => {
  it("exige whatsapp.read e whatsapp.send (legado mcp passa) e resolve client_name só no servidor", async () => {
    const user = await seedConnected("write-scopes@example.com");
    await seedChat(user.id, CHAT_A);
    await createTag(user.id, "Família", "rose");

    const readOnly = await tokenFor(user.id, "mcp whatsapp.read");
    const readOnlyManage = await callTool(readOnly, "manage_tags", { action: "create", name: "X" });
    expect(readOnlyManage.isError).toBe(true);
    expect(readOnlyManage.content[0]?.text).toBe("Escopo insuficiente: whatsapp.send é necessário.");
    const readOnlyChats = await callTool(readOnly, "tag_chats", { chat_ids: [CHAT_A], add: ["Família"] });
    expect(readOnlyChats.isError).toBe(true);
    expect(readOnlyChats.content[0]?.text).toBe("Escopo insuficiente: whatsapp.send é necessário.");

    const sendOnly = await tokenFor(user.id, "mcp whatsapp.send");
    const sendOnlyManage = await callTool(sendOnly, "manage_tags", { action: "create", name: "X" });
    expect(sendOnlyManage.isError).toBe(true);
    expect(sendOnlyManage.content[0]?.text).toBe("Escopo insuficiente: whatsapp.read é necessário.");
    const sendOnlyChats = await callTool(sendOnly, "tag_chats", { chat_ids: [CHAT_A], add: ["Família"] });
    expect(sendOnlyChats.isError).toBe(true);
    expect(sendOnlyChats.content[0]?.text).toBe("Escopo insuficiente: whatsapp.read é necessário.");

    const legacy = await tokenFor(user.id, "mcp");
    const legacyCreated = await callJson(legacy, "manage_tags", {
      action: "create",
      name: "Legado",
      color: "green",
    });
    expect(legacyCreated.created).toBe(true);
    const legacyChats = await callJson(legacy, "tag_chats", { chat_ids: [CHAT_A], add: ["Família"] });
    expect(legacyChats.updated).toBe(1);

    const both = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId: "client-server-name",
      clientName: "Nome do Servidor",
    });
    const withSpoof = await callTool(both, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["Família"],
      client_name: "Nome Falso",
    });
    expect(withSpoof.isError).toBe(true);
    expect(withSpoof.content[0]?.text).toBe(TAG_ERROR_INVALID_DATA);
    const created = await callJson(both, "manage_tags", { action: "create", name: "Servidor", color: "teal" });
    expect(created.created).toBe(true);
    expect((await ctx.store.listTags(user.id)).find((tag) => tag.id === created.tag.tag_id)).toMatchObject({
      created_by_client_name: "Nome do Servidor",
    });
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "create",
      client_name: "Nome do Servidor",
    });
  });

  it("aplica 30/min e 200/h por usuário nas escritas MCP sem afetar o painel", async () => {
    const user = await seedConnected("write-rate@example.com");
    await seedChat(user.id, CHAT_A);
    await createTag(user.id, "Família", "rose");
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send");
    const call = () => callTool(token, "tag_chats", { chat_ids: [CHAT_A], add: ["Família"] });

    const start = ctx.clock.now;
    for (let i = 0; i < 30; i += 1) {
      const result = await call();
      expect(result.isError, `chamada ${i + 1}`).toBeFalsy();
    }
    const minuteLimited = await call();
    expect(minuteLimited.isError).toBe(true);
    parseRateLimitError(minuteLimited);

    // Avança o relógio minuto a minuto: a janela horária continua contando.
    ctx.clock.now = start + 60_000 + 1;
    for (let i = 0; i < 170; i += 1) {
      if (i > 0 && i % 30 === 0) ctx.clock.now += 60_000 + 1;
      const result = await call();
      expect(result.isError, `chamada horária ${i + 1}`).toBeFalsy();
    }
    const hourLimited = await call();
    expect(hourLimited.isError).toBe(true);
    const body = parseRateLimitError(hourLimited);
    expect(body.retry_after).toBeGreaterThan(3000);

    // O balde do painel é independente: mesmo com o MCP esgotado, o usuário humano continua podendo escrever.
    const panel = await postPanelTag("write-rate@example.com", {
      name: "Painel independente",
      color: "blue",
      tab: "conversas",
    });
    expect(panel.status).toBe(302);
  });

  it("compartilha o balde entre clientes OAuth do mesmo usuário, isola o painel (60/min) e respeita disabled", async () => {
    const email = "write-rate-shared@example.com";
    const user = await seedConnected(email);
    await seedChat(user.id, CHAT_A);
    await createTag(user.id, "Família", "rose");
    const tokenA = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId: "client-shared-a",
      clientName: "Cliente A",
    });
    const tokenB = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId: "client-shared-b",
      clientName: "Cliente B",
    });
    const call = (token: string) => callTool(token, "tag_chats", { chat_ids: [CHAT_A], add: ["Família"] });

    const start = ctx.clock.now;
    for (let i = 0; i < 30; i += 1) {
      const token = i % 2 === 0 ? tokenA : tokenB;
      const result = await call(token);
      expect(result.isError, `chamada compartilhada ${i + 1}`).toBeFalsy();
    }
    const limitedA = await call(tokenA);
    expect(limitedA.isError).toBe(true);
    parseRateLimitError(limitedA);
    const limitedB = await call(tokenB);
    expect(limitedB.isError).toBe(true);
    parseRateLimitError(limitedB);

    // O painel tem balde próprio de 60/min e continua funcionando com o MCP esgotado.
    const panelTag = await createTag(user.id, "Painel Independente", "blue");
    const panelPayload = {
      tag_id: panelTag.id,
      name: "Painel Independente",
      color: "blue",
      tab: "conversas",
    };
    for (let i = 0; i < 60; i += 1) {
      const response = await postPanelTagUpdate(email, panelPayload);
      expect(response.status, `painel ${i + 1}`).toBe(302);
    }
    const panelLimited = await postPanelTagUpdate(email, panelPayload);
    expect(panelLimited.status).toBe(429);
    expect(panelLimited.headers.get("retry-after")).toBeTruthy();

    // A janela horária (200/h) também é compartilhada entre os dois clientes.
    ctx.clock.now = start + 60_001;
    for (let i = 0; i < 170; i += 1) {
      if (i > 0 && i % 30 === 0) ctx.clock.now += 60_000 + 1;
      const token = i % 2 === 0 ? tokenA : tokenB;
      const result = await call(token);
      expect(result.isError, `chamada horária compartilhada ${i + 1}`).toBeFalsy();
    }
    const hourLimited = await call(tokenB);
    expect(hourLimited.isError).toBe(true);
    const hourBody = parseRateLimitError(hourLimited);
    expect(hourBody.retry_after).toBeGreaterThan(3000);

    // Com rateLimit.disabled=true, escrita MCP, painel e cota de exclusão ficam liberados.
    const deleteTags = [];
    for (let i = 0; i < 11; i += 1) {
      deleteTags.push(await createTag(user.id, `Desativado ${i}`, "slate"));
    }
    ctx.rateLimit.disabled = true;
    expect((await postPanelTagUpdate(email, panelPayload)).status).toBe(302);
    expect((await call(tokenA)).isError).toBeFalsy();
    for (const tag of deleteTags) {
      expect(
        await callJson(tokenA, "manage_tags", { action: "delete", tag_id: tag.id, confirm: true }),
      ).toEqual({ ok: true, deleted: true });
    }
  });

  it("grava assistant_tag_activity e mcp_call_log apenas com metadados, sem nomes de tags nem chat_id", async () => {
    const user = await seedConnected("write-telemetry@example.com");
    await seedChat(user.id, CHAT_A);
    const token = await tokenFor(user.id, "mcp whatsapp.read whatsapp.send", {
      clientId: "client-write-telemetry",
      clientName: "Assistente Telemetria",
    });

    const created = await callJson(token, "manage_tags", {
      action: "create",
      name: "TagSecretaEscrita",
      color: "violet",
    });
    expect(created.created).toBe(true);
    const chats = await callJson(token, "tag_chats", {
      chat_ids: [CHAT_A],
      add: ["TagSecretaEscrita"],
    });
    expect(chats).toMatchObject({ ok: true, updated: 1, added_links: 1, removed_links: 0 });
    const notFound = await callTool(token, "manage_tags", {
      action: "rename",
      name: "OutraTagSecreta",
      new_name: "NovaTagSecreta",
    });
    expect(notFound.isError).toBe(true);
    expect(notFound.content[0]?.text).toBe(TAG_ERROR_NOT_FOUND);

    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "assign",
      changed_count: 1,
      client_name: "Assistente Telemetria",
    });

    const rows = await waitForLogs(3);
    expect(rows).toHaveLength(3);
    const byTool = Object.fromEntries(rows.map((row) => [row.tool_name, row]));
    expect(byTool.manage_tags).toBeDefined();
    expect(byTool.tag_chats).toMatchObject({
      outcome: "ok",
      error_code: null,
      result_count: 1,
      is_group: null,
    });
    const manageRows = rows.filter((row) => row.tool_name === "manage_tags");
    expect(manageRows).toHaveLength(2);
    expect(manageRows.find((row) => row.error_code === null)).toMatchObject({
      outcome: "ok",
      error_code: null,
      result_count: null,
    });
    expect(manageRows.find((row) => row.error_code !== null)).toMatchObject({
      outcome: "error",
      error_code: "tag_not_found",
    });

    const dump = JSON.stringify(rows);
    for (const secret of [
      "TagSecretaEscrita",
      "OutraTagSecreta",
      "NovaTagSecreta",
      CHAT_A,
      "5511911111111",
    ]) {
      expect(dump).not.toContain(secret);
    }
    expect(dump).not.toMatch(/@(s\.whatsapp\.net|g\.us|lid|broadcast)/);
  });
});
