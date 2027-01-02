import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { OutboundWebhookDispatcher, type OutboundWebhookOptions } from "../src/outbound-webhook.js";
import type { OutboundWebhookHttpRequest } from "../src/outbound-webhook-url.js";
import { Store } from "../src/store.js";
import {
  TAG_ERROR_WEBHOOK_FILTER_DELETE,
  TAG_ERROR_WEBHOOK_FILTER_INVALID,
  TAG_ERROR_WEBHOOK_FILTER_LINK,
} from "../src/tags.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const EMAIL = "webhook-tags@example.com";
const OWNER_PHONE = "5511999999999";
const OWNER_JID = `${OWNER_PHONE}@s.whatsapp.net`;
const BOB = "5511922222222@s.whatsapp.net";
const LID_B = "300000000000099@lid";
const GROUP_A = "120363000000000011@g.us";
const GROUP_B = "120363000000000012@g.us";
const GROUP_C = "120363000000000013@g.us";
const GROUP_D = "120363000000000014@g.us";
const URL_HOOK = "https://hooks.example.test/outbound";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  dispatcher: OutboundWebhookDispatcher;
  calls: OutboundWebhookHttpRequest[];
  setResponder: (fn: (req: OutboundWebhookHttpRequest, callNumber: number) => { status: number } | Promise<{ status: number }>) => void;
  user: { id: string; email: string };
  server: Server;
  base: string;
}

const openDbs: Db[] = [];
const openDispatchers: OutboundWebhookDispatcher[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispatcher of openDispatchers.splice(0)) dispatcher.stop();
  for (const server of openServers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const db of openDbs.splice(0)) await db.close();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error("tempo esgotado esperando condição");
    await sleep(10);
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

async function seedConnectedAccount(
  ctx: { db: Db; store: Store },
  config: ReturnType<typeof loadConfig>,
  userId: string,
  phone: string,
): Promise<void> {
  await ctx.db.query(
    `INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status)
     VALUES ($1,$2,$3,$4,$5,$6,'connected')`,
    [
      userId,
      ctx.store.phoneHash(phone),
      encryptText(config.messageEncryptionKey, phone),
      "w1",
      encryptText(config.messageEncryptionKey, "tok-1"),
      sha256Hex("sec-" + phone),
    ],
  );
}

async function setup(
  env: Record<string, string> = {},
  options: OutboundWebhookOptions = {},
): Promise<Ctx> {
  const db = await createPgliteDb();
  openDbs.push(db);
  await migrate(db);
  const basePort = await freePort();
  const base = `http://127.0.0.1:${basePort}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
    OUTBOUND_WEBHOOK_DEBOUNCE_MS: "15",
    OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
    OUTBOUND_WEBHOOK_RETRY_BASE_MS: "5",
    OUTBOUND_WEBHOOK_DISABLE_AFTER: "10",
    ...env,
  });
  const wuz = new FakeWuzapi();
  const store = new Store(db, config, wuz, createTranscriber(config));
  const user = await store.ensureUser(EMAIL);
  await seedConnectedAccount({ db, store }, config, user.id, OWNER_PHONE);
  const calls: OutboundWebhookHttpRequest[] = [];
  let responder: (req: OutboundWebhookHttpRequest, callNumber: number) => { status: number } | Promise<{ status: number }> =
    () => ({ status: 200 });
  const dispatcher = new OutboundWebhookDispatcher(store, {
    ...options,
    resolver: options.resolver ?? (async () => ["93.184.216.34"]),
    transport: async (req) => {
      calls.push(req);
      return responder(req, calls.length);
    },
  });
  openDispatchers.push(dispatcher);
  const app = createApp({ config, store, auth: createTestAuth(), outboundWebhook: dispatcher });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(basePort, "127.0.0.1", resolve));
  openServers.push(server);
  return {
    db,
    store,
    wuz,
    dispatcher,
    calls,
    setResponder: (fn) => {
      responder = fn;
    },
    user,
    server,
    base,
  };
}

function liveEvent(id: string, chat: string, opts: {
  sender?: string;
  text?: string;
  sentAt?: Date;
  mention?: string[];
} = {}) {
  const at = opts.sentAt ?? new Date();
  return {
    Info: {
      ID: id,
      Chat: chat,
      Sender: opts.sender ?? (chat.endsWith("@g.us") ? BOB : chat),
      PushName: "Remetente",
      Timestamp: at.toISOString(),
      IsGroup: chat.endsWith("@g.us"),
      IsFromMe: false,
    },
    Message: opts.mention
      ? { extendedTextMessage: { text: opts.text ?? "oi", contextInfo: { mentionedJID: opts.mention } } }
      : { conversation: opts.text ?? `texto ${id}` },
  };
}

async function seedChat(
  ctx: Ctx,
  jid: string,
  input: { isGroup?: boolean; name?: string; permission?: "blocked" | "read" | "reply" } = {},
): Promise<void> {
  await ctx.store.upsertChat(ctx.user.id, {
    jid,
    name: input.name ?? "Conversa " + jid.slice(0, 6),
    isGroup: input.isGroup ?? jid.endsWith("@g.us"),
  });
  if (input.permission) await ctx.store.setChatPermission(ctx.user.id, jid, input.permission);
}

async function createTag(ctx: Ctx, name: string, color = "slate") {
  return (await ctx.store.createTag(ctx.user.id, { name, color })).tag;
}

async function configureWebhook(
  ctx: Ctx,
  input: {
    url?: string;
    chatScope?: "allowed" | "reply";
    chatKind?: "all" | "contacts" | "groups";
    mentionsOnly?: boolean;
    tagIds?: string[];
    includeTagNames?: boolean;
    allowAssistantTagChanges?: boolean;
  } = {},
) {
  return ctx.dispatcher.saveWebhook(ctx.user.id, {
    url: input.url ?? URL_HOOK,
    chatScope: input.chatScope ?? "allowed",
    chatKind: input.chatKind ?? "all",
    mentionsOnly: input.mentionsOnly ?? false,
    ...(input.tagIds !== undefined ? { tagIds: input.tagIds } : {}),
    ...(input.includeTagNames !== undefined ? { includeTagNames: input.includeTagNames } : {}),
    ...(input.allowAssistantTagChanges !== undefined
      ? { allowAssistantTagChanges: input.allowAssistantTagChanges }
      : {}),
  });
}

async function ingest(ctx: Ctx, id: string, chat: string, opts: Parameters<typeof liveEvent>[2] = {}): Promise<void> {
  await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent(id, chat, opts));
}

function postForm(
  ctx: Ctx,
  path: string,
  fields: Record<string, string | string[]> = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    cookie: testAuthCookie(EMAIL),
    origin: new URL(ctx.base).origin,
  };
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      for (const item of value) body.append(key, item);
    } else {
      body.append(key, value);
    }
  }
  return fetch(ctx.base + path, { method: "POST", headers, body, redirect: "manual" });
}

async function getPanel(ctx: Ctx): Promise<string> {
  const res = await fetch(`${ctx.base}/?tab=privacidade`, { headers: { cookie: testAuthCookie(EMAIL) } });
  expect(res.status).toBe(200);
  return res.text();
}

async function tokenFor(ctx: Ctx, userId: string, scope: string): Promise<string> {
  const token = "tok-tags-webhook-" + Math.random().toString(36).slice(2);
  await ctx.db.query(
    `INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '1 day')`,
    [sha256Hex(token), sha256Hex(token + "-refresh"), "client-webhook-tags", userId, ctx.base + "/mcp", scope],
  );
  return token;
}

async function callTool(ctx: Ctx, token: string, name: string, args: Record<string, unknown>) {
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

async function callJson(ctx: Ctx, token: string, name: string, args: Record<string, unknown>) {
  const result = await callTool(ctx, token, name, args);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("filtro de tags do webhook de saída", () => {
  it("combina tags com chat_scope, chat_kind e mentions_only usando semântica any", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "20" });
    const familia = await createTag(ctx, "Família", "rose");
    const trabalho = await createTag(ctx, "Trabalho", "blue");
    const outra = await createTag(ctx, "Outra", "green");
    await configureWebhook(ctx, {
      chatScope: "reply",
      chatKind: "groups",
      mentionsOnly: true,
      tagIds: [familia.id, trabalho.id],
    });
    await seedChat(ctx, GROUP_A, { isGroup: true, permission: "reply" });
    await seedChat(ctx, GROUP_B, { isGroup: true, permission: "reply" });
    await seedChat(ctx, GROUP_C, { isGroup: true, permission: "reply" });
    await seedChat(ctx, GROUP_D, { isGroup: true, permission: "read" });
    await seedChat(ctx, BOB, { isGroup: false, permission: "reply" });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], add: [familia.id] });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_B], add: [trabalho.id] });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_C], add: [outra.id] });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_D], add: [familia.id] });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [BOB], add: [familia.id] });

    // Qualquer uma das tags + grupo + reply + menção direta: envia.
    await ingest(ctx, "any-f1", GROUP_A, { mention: [OWNER_JID], text: "chamando" });
    await waitFor(() => ctx.calls.length === 1);
    expect(JSON.parse(ctx.calls[0]!.body)).toMatchObject({ chat_id: GROUP_A, mentions_me: true });

    // Outra tag selecionada (qualquer uma) também envia.
    await ingest(ctx, "any-f2", GROUP_B, { mention: [OWNER_JID], text: "chamando" });
    await waitFor(() => ctx.calls.length === 2);
    expect(JSON.parse(ctx.calls[1]!.body)).toMatchObject({ chat_id: GROUP_B });

    // Sem menção direta: mentions_only barra.
    await ingest(ctx, "any-f3", GROUP_A, { text: "sem menção" });
    // Tag fora do filtro: barra mesmo com menção.
    await ingest(ctx, "any-f4", GROUP_C, { mention: [OWNER_JID], text: "chamando" });
    // Só leitura: chat_scope=reply barra.
    await ingest(ctx, "any-f5", GROUP_D, { mention: [OWNER_JID], text: "chamando" });
    // Contato individual: chat_kind=groups barra.
    await ingest(ctx, "any-f6", BOB, { mention: [OWNER_JID], text: "chamando" });
    await sleep(90);
    expect(ctx.calls).toHaveLength(2);
  });

  it("encontra a tag por alias LID/telefone persistido mesmo depois de clearMessageCache", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "15" });
    const familia = await createTag(ctx, "Família", "rose");
    await configureWebhook(ctx, { chatKind: "all", tagIds: [familia.id] });
    await seedChat(ctx, BOB, { isGroup: false });
    await seedChat(ctx, LID_B, { isGroup: false });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [BOB], add: [familia.id] });
    const left = ctx.store.jidHash(BOB);
    const right = ctx.store.jidHash(LID_B);
    await ctx.db.query(
      `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash)
       VALUES ($1,$2,$3), ($1,$3,$2)
       ON CONFLICT DO NOTHING`,
      [ctx.user.id, left, right],
    );
    await ctx.store.clearMessageCache(ctx.user.id);
    await ingest(ctx, "alias-tag-1", LID_B);
    await waitFor(() => ctx.calls.length === 1);
    expect(JSON.parse(ctx.calls[0]!.body)).toMatchObject({ chat_id: LID_B });
  });

  it("descarta o lote quando a tag é removida durante a janela e aceita quando é adicionada", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "70" });
    const familia = await createTag(ctx, "Família", "rose");
    await configureWebhook(ctx, { tagIds: [familia.id] });
    await seedChat(ctx, GROUP_A, { isGroup: true });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], add: [familia.id] });

    await ingest(ctx, "remove-window", GROUP_A);
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], remove: [familia.id] });
    await sleep(150);
    expect(ctx.calls).toHaveLength(0);
    const deliveries = await ctx.db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(Number(deliveries.rows[0]!.n)).toBe(0);

    await ingest(ctx, "add-window", GROUP_A);
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], add: [familia.id] });
    await waitFor(() => ctx.calls.length === 1);
    expect(JSON.parse(ctx.calls[0]!.body)).toMatchObject({ chat_id: GROUP_A });
  });

  it("não envia se o flush de aliases falhar com filtro de tags ou envio de nomes ativo", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "40" });
    const familia = await createTag(ctx, "Família", "rose");
    await configureWebhook(ctx, { tagIds: [familia.id], includeTagNames: false });
    await seedChat(ctx, GROUP_A, { isGroup: true });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], add: [familia.id] });

    await ingest(ctx, "flush-fail-filter", GROUP_A);
    const spy = vi.spyOn(ctx.store, "flushPendingTagAliases").mockRejectedValue(new Error("falha de alias"));
    await sleep(100);
    expect(ctx.calls).toHaveLength(0);
    spy.mockRestore();

    // Sem filtro, mas com include_tag_names=true, a falha também descarta.
    await configureWebhook(ctx, { tagIds: [], includeTagNames: true });
    await ingest(ctx, "flush-fail-names", GROUP_A);
    const spyNames = vi.spyOn(ctx.store, "flushPendingTagAliases").mockRejectedValue(new Error("falha de alias"));
    await sleep(100);
    expect(ctx.calls).toHaveLength(0);
    spyNames.mockRestore();

    // Sem filtro nem nomes, a falha do flush não bloqueia o aviso.
    await configureWebhook(ctx, { tagIds: [], includeTagNames: false });
    await ingest(ctx, "flush-fail-none", GROUP_A);
    const spyNone = vi.spyOn(ctx.store, "flushPendingTagAliases").mockRejectedValue(new Error("falha de alias"));
    await waitFor(() => ctx.calls.length === 1);
    spyNone.mockRestore();
  });

  it("envia sem tags por padrão, com nomes ordenados no opt-in e nunca grava nomes nem payload no histórico", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "15" });
    const familia = await createTag(ctx, "família", "rose");
    const trabalho = await createTag(ctx, "Trabalho", "blue");
    await configureWebhook(ctx, { tagIds: [], includeTagNames: false });
    await seedChat(ctx, GROUP_A, { isGroup: true });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], add: [trabalho.id, familia.id] });

    await ingest(ctx, "payload-no-tags", GROUP_A);
    await waitFor(() => ctx.calls.length === 1);
    const withoutTags = JSON.parse(ctx.calls[0]!.body) as Record<string, unknown>;
    expect(withoutTags).not.toHaveProperty("tags");
    expect(Object.keys(withoutTags).sort()).toEqual([
      "account_ref",
      "chat_id",
      "chat_name",
      "delivery_id",
      "event",
      "first_message_at",
      "is_group",
      "last_message_at",
      "mentions_me",
      "message_count",
    ]);

    // Opt-in com filtro ativo ainda inclui nomes ordenados, sem ids nem cores.
    await configureWebhook(ctx, { tagIds: [familia.id], includeTagNames: true });
    await ingest(ctx, "payload-with-tags", GROUP_A);
    await waitFor(() => ctx.calls.length === 2);
    const withTags = JSON.parse(ctx.calls[1]!.body) as Record<string, unknown>;
    expect(withTags.tags).toEqual(["família", "Trabalho"]);
    expect(ctx.calls[1]!.body).not.toContain(familia.id);
    expect(ctx.calls[1]!.body).not.toContain(trabalho.id);
    expect(ctx.calls[1]!.body).not.toContain("#FFE4E6");
    expect(ctx.calls[1]!.body).not.toContain("rose");

    // Conversa sem tags com opt-in envia lista vazia.
    await seedChat(ctx, GROUP_B, { isGroup: true });
    await configureWebhook(ctx, { tagIds: [], includeTagNames: true });
    await ingest(ctx, "payload-empty-tags", GROUP_B);
    await waitFor(() => ctx.calls.length === 3);
    expect((JSON.parse(ctx.calls[2]!.body) as Record<string, unknown>).tags).toEqual([]);

    // webhook.test nunca inclui tags, mesmo com a opção ligada.
    const tested = await ctx.dispatcher.sendTest(ctx.user.id);
    expect(tested.ok).toBe(true);
    expect(ctx.calls).toHaveLength(4);
    const testBody = JSON.parse(ctx.calls[3]!.body) as Record<string, unknown>;
    expect(Object.keys(testBody).sort()).toEqual(["account_ref", "delivery_id", "event", "sent_at"]);
    expect(testBody).not.toHaveProperty("tags");

    const deliveryRows = await ctx.db.query<Record<string, unknown>>(
      "SELECT * FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(deliveryRows.rows.length).toBeGreaterThan(0);
    const dump = JSON.stringify(deliveryRows.rows);
    expect(dump).not.toContain("família");
    expect(dump).not.toContain("Trabalho");
    expect(dump).not.toContain("payload");
    for (const row of deliveryRows.rows) {
      expect(Object.keys(row).sort()).toEqual([
        "attempt_count",
        "created_at",
        "error_summary",
        "event",
        "http_status",
        "id",
        "ok",
        "user_id",
      ]);
    }
  });

  it("aborta a retentativa sem alterar o corpo nem enviar nome antigo se a tag mudar ou o envio de nomes for desligado", async () => {
    // Renomeação da tag antes do retry.
    const renameCtx = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "90",
    });
    const antiga = await createTag(renameCtx, "Antiga", "rose");
    await configureWebhook(renameCtx, { tagIds: [], includeTagNames: true });
    await seedChat(renameCtx, GROUP_A, { isGroup: true });
    await renameCtx.store.assignChatTags(renameCtx.user.id, { chatJids: [GROUP_A], add: [antiga.id] });
    renameCtx.setResponder(() => ({ status: 500 }));
    await ingest(renameCtx, "retry-rename", GROUP_A);
    await waitFor(() => renameCtx.calls.length === 1);
    const firstBody = renameCtx.calls[0]!.body;
    expect(JSON.parse(firstBody).tags).toEqual(["Antiga"]);
    await renameCtx.store.renameTag(renameCtx.user.id, { tagId: antiga.id, newName: "Nova" });
    await sleep(260);
    expect(renameCtx.calls).toHaveLength(1);
    expect(renameCtx.calls[0]!.body).toBe(firstBody);
    const renameDelivery = await renameCtx.db.query<{ attempt_count: number; ok: boolean }>(
      "SELECT attempt_count, ok FROM outbound_webhook_deliveries WHERE user_id = $1",
      [renameCtx.user.id],
    );
    expect(renameDelivery.rows[0]).toMatchObject({ attempt_count: 1, ok: false });

    // Remoção da tag da conversa antes do retry.
    const removeCtx = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "90",
    });
    const tag = await createTag(removeCtx, "Família", "rose");
    await configureWebhook(removeCtx, { tagIds: [], includeTagNames: true });
    await seedChat(removeCtx, GROUP_A, { isGroup: true });
    await removeCtx.store.assignChatTags(removeCtx.user.id, { chatJids: [GROUP_A], add: [tag.id] });
    removeCtx.setResponder(() => ({ status: 500 }));
    await ingest(removeCtx, "retry-remove", GROUP_A);
    await waitFor(() => removeCtx.calls.length === 1);
    await removeCtx.store.assignChatTags(removeCtx.user.id, { chatJids: [GROUP_A], remove: [tag.id] });
    await sleep(260);
    expect(removeCtx.calls).toHaveLength(1);

    // Desativação de include_tag_names antes do retry.
    const disableCtx = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "90",
    });
    const family = await createTag(disableCtx, "Família", "rose");
    await configureWebhook(disableCtx, { tagIds: [], includeTagNames: true });
    await seedChat(disableCtx, GROUP_A, { isGroup: true });
    await disableCtx.store.assignChatTags(disableCtx.user.id, { chatJids: [GROUP_A], add: [family.id] });
    disableCtx.setResponder(() => ({ status: 500 }));
    await ingest(disableCtx, "retry-disable", GROUP_A);
    await waitFor(() => disableCtx.calls.length === 1);
    await configureWebhook(disableCtx, { tagIds: [], includeTagNames: false });
    await sleep(260);
    expect(disableCtx.calls).toHaveLength(1);
    expect((JSON.parse(disableCtx.calls[0]!.body) as Record<string, unknown>).tags).toEqual(["Família"]);
  });
});

describe("painel, rotas e proteções do filtro de tags do webhook", () => {
  it("salva filtro e opções com transação, preserva em formulário antigo, limpa ao desmarcar e rejeita ids inválidos", async () => {
    const ctx = await setup();
    const familia = await createTag(ctx, "Família", "rose");
    const otherUser = await ctx.store.ensureUser("outra-conta@example.com");
    await seedConnectedAccount(ctx, configOf(ctx), otherUser.id, "5511888888888");
    const otherTag = (
      await ctx.store.createTag(otherUser.id, { name: "Outra conta", color: "blue" })
    ).tag;

    const created = await postForm(ctx, "/settings/outbound-webhook", {
      url: URL_HOOK,
      chat_scope: "allowed",
      tag_filter_submitted: "1",
      tag_options_submitted: "1",
      tag_ids: [familia.id],
      include_tag_names: "1",
      allow_assistant_tag_changes: "1",
    });
    expect(created.status).toBe(200);
    const createdHtml = await created.text();
    expect(createdHtml).toContain("Família");
    expect(createdHtml).toContain('name="tag_ids"');
    expect(createdHtml).toContain(`value="${familia.id}" checked`);
    expect(createdHtml).toContain('name="include_tag_names" value="1" checked');
    expect(createdHtml).toContain('name="allow_assistant_tag_changes" value="1" checked');
    expect(createdHtml).toContain("Avisar quando a conversa tiver qualquer uma das tags selecionadas.");
    expect(createdHtml).toContain(
      "Selecione as tags para receber avisos somente dessas conversas e grupos. Sem seleção, valem apenas os outros filtros.",
    );
    expect(createdHtml).toContain(
      "Os nomes das tags serão enviados ao endereço configurado. Não use telefones ou informações sensíveis nos nomes.",
    );
    expect(createdHtml).not.toMatch(/\bRAM\b/);
    const panel = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(panel).toMatchObject({
      tagIds: [familia.id],
      includeTagNames: true,
      allowAssistantTagChanges: true,
    });
    expect(panel.tagOptions).toEqual([
      {
        id: familia.id,
        name: "Família",
        colorKey: "rose",
        colorHex: null,
        bg: "#FFE4E6",
        fg: "#881337",
      },
    ]);

    // Formulário antigo sem tag_filter_submitted/opções preserva o salvo.
    const legacy = await postForm(ctx, "/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "allowed",
    });
    expect(legacy.status).toBe(302);
    const preserved = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(preserved).toMatchObject({
      url: "https://hooks2.example.test/outbound",
      tagIds: [familia.id],
      includeTagNames: true,
      allowAssistantTagChanges: true,
    });

    // Desmarcar todas limpa filtro e opções.
    const cleared = await postForm(ctx, "/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "allowed",
      tag_filter_submitted: "1",
    });
    expect(cleared.status).toBe(302);
    const afterClear = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(afterClear).toMatchObject({
      tagIds: [],
      includeTagNames: false,
      allowAssistantTagChanges: false,
    });

    // Salva filtro de novo e tenta enviar id de outra conta: erro exato e rascunho seguro.
    await postForm(ctx, "/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "allowed",
      tag_filter_submitted: "1",
      tag_options_submitted: "1",
      tag_ids: [familia.id],
      include_tag_names: "1",
    });
    const invalidOther = await postForm(ctx, "/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "reply",
      tag_filter_submitted: "1",
      tag_options_submitted: "1",
      tag_ids: [familia.id, otherTag.id],
      include_tag_names: "1",
      allow_assistant_tag_changes: "1",
    });
    expect(invalidOther.status).toBe(400);
    expect(invalidOther.headers.get("cache-control")).toBe("no-store");
    const invalidHtml = await invalidOther.text();
    expect(invalidHtml).toContain(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    expect(invalidHtml).toContain(`value="${familia.id}" checked`);
    expect(invalidHtml).not.toContain(otherTag.id);
    expect(invalidHtml).toContain('name="include_tag_names" value="1" checked');
    expect(invalidHtml).toContain('name="allow_assistant_tag_changes" value="1" checked');
    const afterInvalid = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(afterInvalid).toMatchObject({
      tagIds: [familia.id],
      includeTagNames: true,
      allowAssistantTagChanges: false,
    });

    // Tipo/valor inválido no POST (campo vazio ou item vazio) e no store direto.
    for (const fields of [
      { url: URL_HOOK, chat_scope: "allowed", tag_filter_submitted: "1", tag_ids: "" },
      { url: URL_HOOK, chat_scope: "allowed", tag_filter_submitted: "1", tag_ids: ["", familia.id] },
    ]) {
      const res = await postForm(ctx, "/settings/outbound-webhook", fields);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    }
    await expect(
      ctx.dispatcher.saveWebhook(ctx.user.id, {
        url: URL_HOOK,
        chatScope: "allowed",
        mentionsOnly: false,
        tagIds: [123 as unknown as string],
      }),
    ).rejects.toThrow(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    await expect(
      ctx.dispatcher.saveWebhook(ctx.user.id, {
        url: URL_HOOK,
        chatScope: "allowed",
        mentionsOnly: false,
        tagIds: [otherTag.id],
      }),
    ).rejects.toThrow(TAG_ERROR_WEBHOOK_FILTER_INVALID);
  });

  it("recusa excluir tag do filtro no painel e no MCP, mas permite quando o webhook é removido", async () => {
    const ctx = await setup();
    const familia = await createTag(ctx, "Família", "rose");
    await configureWebhook(ctx, { tagIds: [familia.id] });

    const panelDelete = await postForm(ctx, "/settings/tags/delete", {
      tag_id: familia.id,
      tab: "conversas",
    });
    expect(panelDelete.status).toBe(400);
    expect(await panelDelete.text()).toContain(TAG_ERROR_WEBHOOK_FILTER_DELETE);
    expect(await ctx.store.listTags(ctx.user.id)).toHaveLength(1);

    const token = await tokenFor(ctx, ctx.user.id, "mcp whatsapp.read whatsapp.send");
    const managedDelete = await callTool(ctx, token, "manage_tags", {
      action: "delete",
      tag_id: familia.id,
      confirm: true,
    });
    expect(managedDelete.isError).toBe(true);
    expect(managedDelete.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_DELETE);

    expect(await ctx.dispatcher.deleteWebhook(ctx.user.id)).toBe(true);
    const filterRows = await ctx.db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbound_webhook_tags WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(Number(filterRows.rows[0]!.n)).toBe(0);
    expect((await ctx.store.listTags(ctx.user.id)).map((tag) => tag.id)).toEqual([familia.id]);
    const nowDeletable = await ctx.store.deleteTag(ctx.user.id, { tagId: familia.id });
    expect(nowDeletable.deleted).toBe(true);
  });

  it("bloqueia o MCP de alterar vínculos de tag do filtro sem permissão e libera com allow_assistant_tag_changes", async () => {
    const ctx = await setup();
    const chat = "5511933333333@s.whatsapp.net";
    await seedChat(ctx, chat, { isGroup: false });
    const filtrada = await createTag(ctx, "Avisos", "amber");
    await configureWebhook(ctx, { tagIds: [filtrada.id], allowAssistantTagChanges: false });
    const token = await tokenFor(ctx, ctx.user.id, "mcp whatsapp.read whatsapp.send");

    const blockedAdd = await callTool(ctx, token, "tag_chats", {
      chat_ids: [chat],
      add: ["Avisos"],
    });
    expect(blockedAdd.isError).toBe(true);
    expect(blockedAdd.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_LINK);

    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [chat], add: [filtrada.id] });
    const blockedRemove = await callTool(ctx, token, "tag_chats", {
      chat_ids: [chat],
      remove: ["Avisos"],
    });
    expect(blockedRemove.isError).toBe(true);
    expect(blockedRemove.content[0]?.text).toBe(TAG_ERROR_WEBHOOK_FILTER_LINK);

    await configureWebhook(ctx, { tagIds: [filtrada.id], allowAssistantTagChanges: true });
    const allowedRemove = await callJson(ctx, token, "tag_chats", {
      chat_ids: [chat],
      remove: ["Avisos"],
    });
    expect(allowedRemove).toMatchObject({ ok: true, updated: 1, removed_links: 1 });
    const allowedAdd = await callJson(ctx, token, "tag_chats", {
      chat_ids: [chat],
      add: ["Avisos"],
    });
    expect(allowedAdd).toMatchObject({ ok: true, updated: 1, added_links: 1 });
  });

  it("disconnectAndWipe apaga tags e filtro do webhook sem erro de ON DELETE RESTRICT", async () => {
    const ctx = await setup();
    const familia = await createTag(ctx, "Família", "rose");
    await seedChat(ctx, GROUP_A, { isGroup: true });
    await ctx.store.assignChatTags(ctx.user.id, { chatJids: [GROUP_A], add: [familia.id] });
    const left = ctx.store.jidHash(GROUP_A);
    const right = ctx.store.jidHash(GROUP_B);
    await ctx.db.query(
      "INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash) VALUES ($1,$2,$3)",
      [ctx.user.id, left, right],
    );
    await configureWebhook(ctx, { tagIds: [familia.id], includeTagNames: true, allowAssistantTagChanges: true });

    await expect(disconnectAndWipe(ctx.store, ctx.user.id)).resolves.toBeUndefined();
    const rows = await ctx.db.query<{
      tags: string | number;
      chat_tags: string | number;
      aliases: string | number;
      webhooks: string | number;
      webhook_tags: string | number;
    }>(`SELECT
        (SELECT COUNT(*) FROM tags WHERE user_id = $1) AS tags,
        (SELECT COUNT(*) FROM chat_tags WHERE user_id = $1) AS chat_tags,
        (SELECT COUNT(*) FROM chat_tag_aliases WHERE user_id = $1) AS aliases,
        (SELECT COUNT(*) FROM outbound_webhooks WHERE user_id = $1) AS webhooks,
        (SELECT COUNT(*) FROM outbound_webhook_tags WHERE user_id = $1) AS webhook_tags`, [ctx.user.id]);
    expect(Number(rows.rows[0]!.tags)).toBe(0);
    expect(Number(rows.rows[0]!.chat_tags)).toBe(0);
    expect(Number(rows.rows[0]!.aliases)).toBe(0);
    expect(Number(rows.rows[0]!.webhooks)).toBe(0);
    expect(Number(rows.rows[0]!.webhook_tags)).toBe(0);
  });

  it("mostra orientação quando a conta ainda não tem tags e preserva opções desmarcadas por padrão", async () => {
    const ctx = await setup();
    const html = await getPanel(ctx);
    expect(html).toContain("Filtrar por tags");
    expect(html).toContain("Você ainda não tem tags. Crie uma na aba Contatos ou Grupos para usar o filtro.");
    expect(html).toContain('name="tag_filter_submitted" value="1"');
    expect(html).toContain('name="include_tag_names" value="1"');
    expect(html).not.toMatch(/name="include_tag_names"[^>]*checked/);
    expect(html).toContain('name="allow_assistant_tag_changes" value="1"');
    expect(html).not.toMatch(/name="allow_assistant_tag_changes"[^>]*checked/);
    expect(html).toContain("Os nomes das tags serão enviados ao endereço configurado. Não use telefones ou informações sensíveis nos nomes.");
    expect(html).toContain("Permitir que o assistente altere quais conversas geram avisos");
    expect(html).not.toMatch(/\bRAM\b/);
  });
});

function configOf(ctx: Ctx) {
  return ctx.store.config;
}
