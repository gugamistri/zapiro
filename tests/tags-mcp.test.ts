import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import type { ParsedMessage } from "../src/events.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import {
  TAG_ERROR_CHAT_TAGS_MISMATCH,
  TAG_ERROR_FILTER_INVALID,
  TAG_ERROR_MATCH_INVALID,
  TAG_ERROR_MATCH_WITHOUT_TAGS,
} from "../src/tags.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const CHAT_A = "5511911111111@s.whatsapp.net";
const CHAT_B = "5511922222222@s.whatsapp.net";
const CHAT_C = "5511933333333@s.whatsapp.net";
const LID_A = "300000000000001@lid";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
  server: Server;
  base: string;
  transcriber: { calls: number };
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
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, cache, server, base, transcriber };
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

async function tokenFor(userId: string, scope: string): Promise<string> {
  const token = "tok-" + Math.random().toString(36).slice(2) + "-" + Date.now();
  await ctx.db.query(
    `INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '1 day')`,
    [sha256Hex(token), sha256Hex(token + "-refresh"), "client-tags-test", userId, ctx.base + "/mcp", scope],
  );
  return token;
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
