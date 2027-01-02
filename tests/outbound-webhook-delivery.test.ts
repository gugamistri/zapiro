import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { decryptText, encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { OutboundWebhookDispatcher, OUTBOUND_WEBHOOK_MESSAGES, signOutboundWebhook, type OutboundWebhookOptions } from "../src/outbound-webhook.js";
import type { OutboundWebhookHttpRequest } from "../src/outbound-webhook-url.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const KEY = Buffer.from("a".repeat(64), "hex");
const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363000000000002@g.us";
const BOB = "5511922222222@s.whatsapp.net";
const OWNER_PHONE = "5511999999999";
const OWNER_JID = `${OWNER_PHONE}@s.whatsapp.net`;
const URL_HOOK = "https://hooks.example.test/outbound";

const openDbs: Db[] = [];
const openDispatchers: OutboundWebhookDispatcher[] = [];

afterEach(async () => {
  for (const dispatcher of openDispatchers.splice(0)) dispatcher.stop();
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

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  dispatcher: OutboundWebhookDispatcher;
  calls: OutboundWebhookHttpRequest[];
  setResponder: (fn: (req: OutboundWebhookHttpRequest, callNumber: number) => { status: number } | Promise<{ status: number }>) => void;
  user: { id: string; email: string };
}

async function setup(
  env: Record<string, string> = {},
  options: OutboundWebhookOptions & { resolverImpl?: () => Promise<string[]> } = {},
): Promise<Ctx> {
  const db = await createPgliteDb();
  openDbs.push(db);
  await migrate(db);
  const config = loadConfig({
    NODE_ENV: "test",
    MESSAGE_ENCRYPTION_KEY: KEY.toString("hex"),
    TRANSCRIBE_PROVIDER: "none",
    OUTBOUND_WEBHOOK_DEBOUNCE_MS: "20",
    OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
    OUTBOUND_WEBHOOK_RETRY_BASE_MS: "5",
    OUTBOUND_WEBHOOK_DISABLE_AFTER: "10",
    ...env,
  });
  const wuz = new FakeWuzapi();
  const store = new Store(db, config, wuz, createTranscriber(config));
  const user = await store.ensureUser("webhook@example.com");
  await db.query(
    `INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status)
     VALUES ($1,$2,$3,$4,$5,$6,'connected')`,
    [
      user.id,
      store.phoneHash(OWNER_PHONE),
      encryptText(config.messageEncryptionKey, OWNER_PHONE),
      "w1",
      encryptText(config.messageEncryptionKey, "tok-1"),
      sha256Hex("sec-1"),
    ],
  );
  const calls: OutboundWebhookHttpRequest[] = [];
  let responder: (req: OutboundWebhookHttpRequest, callNumber: number) => { status: number } | Promise<{ status: number }> =
    () => ({ status: 200 });
  const { resolverImpl, ...rest } = options;
  const dispatcher = new OutboundWebhookDispatcher(store, {
    ...rest,
    resolver: resolverImpl ?? (async () => ["93.184.216.34"]),
    transport: async (req) => {
      calls.push(req);
      return responder(req, calls.length);
    },
  });
  openDispatchers.push(dispatcher);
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
  };
}

function liveEvent(id: string, chat: string, opts: {
  sender?: string;
  text?: string;
  sentAt?: Date;
  fromMe?: boolean;
  mention?: string[];
  message?: Record<string, unknown>;
} = {}) {
  const at = opts.sentAt ?? new Date();
  return {
    Info: {
      ID: id,
      Chat: chat,
      Sender: opts.sender ?? chat,
      PushName: "Remetente",
      Timestamp: at.toISOString(),
      IsGroup: chat.endsWith("@g.us"),
      IsFromMe: opts.fromMe ?? false,
    },
    Message: opts.message ?? (opts.mention
      ? { extendedTextMessage: { text: opts.text ?? "oi", contextInfo: { mentionedJID: opts.mention } } }
      : { conversation: opts.text ?? `texto ${id}` }),
  };
}

async function configureWebhook(
  ctx: Ctx,
  input: Partial<{ chatScope: "allowed" | "reply"; mentionsOnly: boolean; chatKind: "all" | "contacts" | "groups" }> = {},
) {
  const saved = await ctx.dispatcher.saveWebhook(ctx.user.id, {
    url: URL_HOOK,
    chatScope: input.chatScope ?? "allowed",
    mentionsOnly: input.mentionsOnly ?? false,
    ...(input.chatKind ? { chatKind: input.chatKind } : {}),
  });
  expect(saved.secret).toMatch(/^whsec_/);
  return saved.secret!;
}

describe("entrega do webhook de saída", () => {
  it("usa janela fixa padrão de 60 s contada da primeira mensagem, sem reiniciar nem estender", async () => {
    vi.useFakeTimers();
    try {
      const start = new Date("2027-01-01T12:00:00.000Z");
      vi.setSystemTime(start);
      const config = loadConfig({
        NODE_ENV: "test",
        MESSAGE_ENCRYPTION_KEY: KEY.toString("hex"),
        TRANSCRIBE_PROVIDER: "none",
      });
      expect(config.outboundWebhookDebounceMs).toBe(60_000);

      const calls: OutboundWebhookHttpRequest[] = [];
      const userId = "user-fixed-window";
      const webhookRow = {
        user_id: userId,
        url: URL_HOOK,
        secret_enc: encryptText(config.messageEncryptionKey, "whsec_janelafixa"),
        enabled: true,
        chat_scope: "allowed",
        chat_kind: "all",
        mentions_only: false,
        consecutive_failures: 0,
        disabled_reason: null,
        disabled_at: null,
        last_delivery_at: null,
        last_delivery_ok: null,
        last_http_status: null,
        last_error: null,
        created_at: start,
        updated_at: start,
      };
      const store = {
        config,
        jidHash: (jid: string) => jid,
        db: {
          query: async (sql: string) => {
            if (sql.includes("SELECT * FROM outbound_webhooks")) return { rows: [webhookRow], rowCount: 1 };
            return { rows: [], rowCount: 0 };
          },
        },
        setOutboundWebhookSink: () => undefined,
        getUser: async () => ({ id: userId, email: "fixed-window@example.com" }),
        getReadableChatForOutbound: async () => ({
          user_id: userId,
          jid: GROUP,
          name: "Grupo",
          is_group: true,
          permission: "allowed",
          last_message_at: null,
        }),
      } as unknown as Store;
      const dispatcher = new OutboundWebhookDispatcher(store, {
        resolver: async () => ["93.184.216.34"],
        transport: async (req) => {
          calls.push(req);
          return { status: 200 };
        },
      });
      openDispatchers.push(dispatcher);

      await dispatcher.handleLiveMessage(userId, {
        chatJid: GROUP,
        isGroup: true,
        sentAt: start,
        mentionsMe: false,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      // Mensagem seguinte entra no mesmo lote, mas não reinicia nem estende o prazo.
      await dispatcher.handleLiveMessage(userId, {
        chatJid: GROUP,
        isGroup: true,
        sentAt: new Date(start.getTime() + 30_000),
        mentionsMe: true,
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await dispatcher.waitForIdle(userId);
      expect(calls).toHaveLength(1);
      expect(JSON.parse(calls[0]!.body)).toMatchObject({
        chat_id: GROUP,
        message_count: 2,
        first_message_at: start.toISOString(),
        last_message_at: new Date(start.getTime() + 30_000).toISOString(),
        mentions_me: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("envia message.received assinado após debounce, com payload mínimo e sem conteúdo/remetente", async () => {
    const ctx = await setup();
    const secret = await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo Teste", isGroup: true });
    const first = new Date("2027-01-01T12:00:00.000Z");
    const second = new Date("2027-01-01T12:00:12.000Z");
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("m1", GROUP, {
      sender: BOB,
      text: "conteúdo ultra secreto",
      sentAt: first,
    }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("m2", GROUP, {
      sender: BOB,
      text: "outro texto privado",
      sentAt: second,
    }));
    await waitFor(() => ctx.calls.length === 1);
    await ctx.dispatcher.waitForIdle(ctx.user.id);

    const call = ctx.calls[0]!;
    expect(call.url.href).toBe(`${URL_HOOK}`);
    expect(call.addresses).toEqual(["93.184.216.34"]);
    expect(call.headers["Content-Type"]).toBe("application/json; charset=utf-8");
    expect(call.headers["User-Agent"]).toBe("Zapiro-Outbound-Webhook/1");
    expect(call.headers["X-Zapiro-Event"]).toBe("message.received");
    const body = JSON.parse(call.body) as Record<string, unknown>;
    expect(body).toEqual({
      event: "message.received",
      delivery_id: call.headers["X-Zapiro-Delivery"],
      account_ref: body.account_ref,
      chat_id: GROUP,
      chat_name: "Grupo Teste",
      is_group: true,
      message_count: 2,
      first_message_at: first.toISOString(),
      last_message_at: second.toISOString(),
      mentions_me: false,
    });
    expect(String(body.account_ref)).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(String(body.delivery_id)).toMatch(/^[0-9a-f]{32}$/);
    const timestamp = call.headers["X-Zapiro-Timestamp"]!;
    expect(timestamp).toMatch(/^\d+$/);
    expect(call.headers["X-Zapiro-Signature"]).toBe(signOutboundWebhook(secret, timestamp, call.body));
    const expected = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${call.body}`).digest("hex")}`;
    expect(call.headers["X-Zapiro-Signature"]).toMatch(/^t=\d{10},v1=[0-9a-f]{64}$/);
    expect(call.headers["X-Zapiro-Signature"]!.startsWith(`t=${timestamp},`)).toBe(true);
    expect(timingSafeEqual(Buffer.from(call.headers["X-Zapiro-Signature"]!), Buffer.from(expected))).toBe(true);

    // Conteúdo, mídia e JID do remetente nunca aparecem no payload nem nas tabelas.
    expect(call.body).not.toContain("conteúdo ultra secreto");
    expect(call.body).not.toContain("outro texto privado");
    expect(call.body).not.toContain(BOB);
    expect(call.body).not.toContain("5511922222222");
    const webhookRows = await ctx.db.query<Record<string, unknown>>("SELECT * FROM outbound_webhooks");
    const deliveryRows = await ctx.db.query<Record<string, unknown>>("SELECT * FROM outbound_webhook_deliveries");
    const dump = JSON.stringify({ webhookRows: webhookRows.rows, deliveryRows: deliveryRows.rows });
    expect(dump).not.toContain("conteúdo ultra secreto");
    expect(dump).not.toContain(BOB);
    expect(dump).not.toContain(GROUP);
    expect(dump).not.toContain("Grupo Teste");
    expect(dump).not.toContain(secret);
    expect(webhookRows.rows[0]?.secret_enc).not.toBe(secret);
    expect(decryptText(KEY, String(webhookRows.rows[0]?.secret_enc))).toBe(secret);
    expect(deliveryRows.rows[0]).toMatchObject({ event: "message.received", ok: true, http_status: 200, attempt_count: 1 });
  });

  it("agrega rajada na mesma conversa com contagem, horários e mentions_me em OU; outra conversa gera outro evento", async () => {
    const ctx = await setup();
    await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx.store.upsertChat(ctx.user.id, { jid: OTHER_GROUP, name: "Outro", isGroup: true });
    const t0 = new Date("2027-01-01T10:00:00.000Z");
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("b1", GROUP, { sender: BOB, sentAt: t0 }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("b2", GROUP, {
      sender: BOB,
      sentAt: new Date(t0.getTime() + 5000),
      mention: [OWNER_JID],
      text: "te chamei",
    }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("b3", GROUP, {
      sender: BOB,
      sentAt: new Date(t0.getTime() + 12000),
    }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("o1", OTHER_GROUP, {
      sender: BOB,
      sentAt: new Date(t0.getTime() + 1000),
    }));
    await waitFor(() => ctx.calls.length === 2);
    await ctx.dispatcher.waitForIdle(ctx.user.id);
    const byChat = new Map(ctx.calls.map((call) => [JSON.parse(call.body).chat_id as string, call]));
    const groupCall = byChat.get(GROUP)!;
    const groupBody = JSON.parse(groupCall.body);
    expect(groupBody).toMatchObject({
      chat_id: GROUP,
      message_count: 3,
      first_message_at: t0.toISOString(),
      last_message_at: new Date(t0.getTime() + 12000).toISOString(),
      mentions_me: true,
    });
    const otherBody = JSON.parse(byChat.get(OTHER_GROUP)!.body);
    expect(otherBody).toMatchObject({ chat_id: OTHER_GROUP, message_count: 1, mentions_me: false });
  });

  it("aplica filtros chat_scope=reply e mentions_only, e descarta lote se a conversa for bloqueada no meio do debounce", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "40" });
    await configureWebhook(ctx, { chatScope: "reply", mentionsOnly: true });
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    // Conversa em só leitura não passa no filtro reply.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("f1", GROUP, { mention: [OWNER_JID] }));
    await sleep(90);
    expect(ctx.calls).toHaveLength(0);

    await ctx.store.setChatPermission(ctx.user.id, GROUP, "reply");
    // @todos não conta como menção direta com mentions_only.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("f2", GROUP, { text: "@todos vejam isso" }));
    await sleep(90);
    expect(ctx.calls).toHaveLength(0);

    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("f3", GROUP, { mention: [OWNER_JID], text: "chamando" }));
    await waitFor(() => ctx.calls.length === 1);
    expect(JSON.parse(ctx.calls[0]!.body)).toMatchObject({ mentions_me: true, message_count: 1 });

    // Bloqueio durante o debounce: nada é enviado.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("f4", GROUP, { mention: [OWNER_JID], text: "vai bloquear" }));
    await ctx.store.setChatPermission(ctx.user.id, GROUP, "blocked");
    await sleep(110);
    expect(ctx.calls).toHaveLength(1);
  });

  it("aplica chat_kind combinado com chat_scope e mentions_only", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "15" });
    await configureWebhook(ctx, { chatKind: "contacts", chatScope: "allowed" });
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx.store.upsertChat(ctx.user.id, { jid: BOB, name: "Bob", isGroup: false });

    // contacts + allowed: só contato individual.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("kind-g1", GROUP, { sender: BOB }));
    await sleep(60);
    expect(ctx.calls).toHaveLength(0);
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("kind-c1", BOB, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 1);
    expect(JSON.parse(ctx.calls[0]!.body)).toMatchObject({ chat_id: BOB, is_group: false });

    // groups + reply: só grupo com envio liberado.
    await ctx.dispatcher.saveWebhook(ctx.user.id, {
      url: URL_HOOK,
      chatScope: "reply",
      chatKind: "groups",
      mentionsOnly: false,
    });
    await ctx.store.setChatPermission(ctx.user.id, GROUP, "reply");
    await ctx.store.setChatPermission(ctx.user.id, BOB, "reply");
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("kind-c2", BOB, { sender: BOB }));
    await sleep(60);
    expect(ctx.calls).toHaveLength(1);
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("kind-g2", GROUP, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 2);
    expect(JSON.parse(ctx.calls[1]!.body)).toMatchObject({ chat_id: GROUP, is_group: true });

    // groups + mentions_only: @todos não conta; menção direta envia.
    await ctx.dispatcher.saveWebhook(ctx.user.id, {
      url: URL_HOOK,
      chatScope: "reply",
      chatKind: "groups",
      mentionsOnly: true,
    });
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("kind-g3", GROUP, { sender: BOB, text: "@todos" }));
    await sleep(60);
    expect(ctx.calls).toHaveLength(2);
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("kind-g4", GROUP, {
      sender: BOB,
      mention: [OWNER_JID],
      text: "chamando",
    }));
    await waitFor(() => ctx.calls.length === 3);
    expect(JSON.parse(ctx.calls[2]!.body)).toMatchObject({ chat_id: GROUP, mentions_me: true });
  });

  it("descarta lote fora do filtro novo se o chat_kind mudar durante o debounce", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "60" });
    await configureWebhook(ctx, { chatKind: "all" });
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("switch-debounce", GROUP, { sender: BOB }));
    await ctx.dispatcher.saveWebhook(ctx.user.id, {
      url: URL_HOOK,
      chatScope: "allowed",
      chatKind: "contacts",
      mentionsOnly: false,
    });
    await sleep(120);
    expect(ctx.calls).toHaveLength(0);
    const deliveries = await ctx.db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(Number(deliveries.rows[0]!.n)).toBe(0);
  });

  it("não faz nova tentativa e registra a falha já ocorrida se o chat_kind mudar entre retries", async () => {
    const ctx = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "80",
    });
    await configureWebhook(ctx, { chatKind: "all" });
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    ctx.setResponder(() => ({ status: 500 }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("switch-retry", GROUP, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 1);
    await ctx.dispatcher.saveWebhook(ctx.user.id, {
      url: URL_HOOK,
      chatScope: "allowed",
      chatKind: "contacts",
      mentionsOnly: false,
    });
    await waitFor(async () => {
      const rows = await ctx.db.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE user_id = $1",
        [ctx.user.id],
      );
      return Number(rows.rows[0]!.n) === 1;
    });
    await sleep(120);
    expect(ctx.calls).toHaveLength(1);
    const delivery = await ctx.db.query<{ ok: boolean; http_status: number; attempt_count: number }>(
      "SELECT ok, http_status, attempt_count FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(delivery.rows[0]).toMatchObject({ ok: false, http_status: 500, attempt_count: 1 });
    const panel = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(panel).toMatchObject({ consecutiveFailures: 1, lastHttpStatus: 500, lastError: "O receptor respondeu HTTP 500." });
  });

  it("desativar o webhook entre uma tentativa 500 e o retry não registra falha nem altera o histórico", async () => {
    const ctx = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "80",
    });
    await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    ctx.setResponder(() => ({ status: 500 }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("disable-retry", GROUP, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 1);

    const before = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(before).toMatchObject({
      enabled: true,
      consecutiveFailures: 0,
      lastDeliveryAt: null,
      lastDeliveryOk: null,
      lastHttpStatus: null,
      lastError: null,
    });
    const deliveriesBefore = await ctx.db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(Number(deliveriesBefore.rows[0]!.n)).toBe(0);

    expect(await ctx.dispatcher.setEnabled(ctx.user.id, false)).toBe(true);
    await sleep(160);

    expect(ctx.calls).toHaveLength(1);
    const after = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(after).toMatchObject({
      enabled: false,
      consecutiveFailures: before.consecutiveFailures,
      lastDeliveryAt: before.lastDeliveryAt,
      lastDeliveryOk: before.lastDeliveryOk,
      lastHttpStatus: before.lastHttpStatus,
      lastError: before.lastError,
    });
    const deliveriesAfter = await ctx.db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(Number(deliveriesAfter.rows[0]!.n)).toBe(0);
  });

  it("não dispara para HistorySync, fromMe, broadcast/status, duplicada, edição, revogação ou voto", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "15" });
    await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    const now = new Date();
    // Duplicada: conta uma vez.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("dup", GROUP, { sender: BOB, text: "normal", sentAt: now }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("dup", GROUP, { sender: BOB, text: "normal", sentAt: now }));
    // fromMe.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("mine", GROUP, { sender: OWNER_JID, fromMe: true, sentAt: now }));
    // broadcast/status.
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("st", "status@broadcast", { sender: BOB, sentAt: now }));
    // edição, revogação e voto.
    await ctx.store.ingestWebhookEvent(ctx.user.id, {
      Info: { ID: "edit1", Chat: GROUP, Sender: BOB, Timestamp: now.toISOString(), IsGroup: true },
      Message: { protocolMessage: { type: 14, key: { ID: "dup" }, editedMessage: { conversation: "editado" } } },
    });
    await ctx.store.ingestWebhookEvent(ctx.user.id, {
      Info: { ID: "rev1", Chat: GROUP, Sender: BOB, Timestamp: now.toISOString(), IsGroup: true },
      Message: { protocolMessage: { type: 0, key: { ID: "dup" } } },
    });
    await ctx.store.ingestWebhookEvent(ctx.user.id, {
      Info: { ID: "vote1", Chat: GROUP, Sender: BOB, Timestamp: now.toISOString(), IsGroup: true },
      pollVote: { pollCreationMsgID: "poll1", selectedOptions: ["A"] },
    });
    // HistorySync de pareamento/reconexão.
    await ctx.store.ingestHistorySyncEvent(ctx.user.id, {
      Data: {
        syncType: 3,
        conversations: [{
          ID: GROUP,
          name: "Grupo",
          messages: [{
            message: {
              key: { remoteJID: GROUP, fromMe: false, ID: "hist1", participant: BOB },
              messageTimestamp: Math.floor(now.getTime() / 1000),
              pushName: "Remetente",
              message: { conversation: "historico" },
            },
          }],
        }],
      },
    });
    await waitFor(() => ctx.calls.length === 1);
    await ctx.dispatcher.waitForIdle(ctx.user.id);
    await sleep(50);
    expect(ctx.calls).toHaveLength(1);
    const body = JSON.parse(ctx.calls[0]!.body);
    expect(body).toMatchObject({ message_count: 1, chat_id: GROUP });
    expect(ctx.calls[0]!.body).not.toContain("historico");
    expect(ctx.calls[0]!.body).not.toContain("editado");
  });

  it("retenta com backoff reutilizando delivery_id e corpo, com timestamp e assinatura novos", async () => {
    const ctx = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "5",
    });
    const secret = await configureWebhook(ctx);
    // Relógio controlado para provar que retentativa gera timestamp/assinatura novos.
    let clock = 1_800_000_000_000;
    ctx.dispatcher.stop();
    const custom = new OutboundWebhookDispatcher(ctx.store, {
      resolver: async () => ["93.184.216.34"],
      now: () => clock,
      transport: async (req) => {
        ctx.calls.push(req);
        clock += 1000;
        return { status: ctx.calls.length < 3 ? 500 : 200 };
      },
    });
    openDispatchers.push(custom);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("r1", GROUP, { sender: BOB, sentAt: new Date(clock) }));
    await waitFor(() => ctx.calls.length >= 3);
    await custom.waitForIdle(ctx.user.id);
    const bodies = ctx.calls.map((call) => call.body);
    const ids = ctx.calls.map((call) => call.headers["X-Zapiro-Delivery"]);
    const timestamps = ctx.calls.map((call) => call.headers["X-Zapiro-Timestamp"]);
    const signatures = ctx.calls.map((call) => call.headers["X-Zapiro-Signature"]);
    expect(new Set(bodies).size).toBe(1);
    expect(new Set(ids).size).toBe(1);
    expect(new Set(timestamps).size).toBe(3);
    expect(new Set(signatures).size).toBe(3);
    for (let i = 0; i < ctx.calls.length; i += 1) {
      expect(signatures[i]).toBe(signOutboundWebhook(secret, timestamps[i]!, bodies[i]!));
    }
    const delivery = await ctx.db.query<{ attempt_count: number; ok: boolean }>(
      "SELECT attempt_count, ok FROM outbound_webhook_deliveries WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(delivery.rows[0]).toMatchObject({ ok: true, attempt_count: 3 });
  });

  it("desativa após 10 falhas seguidas e reativar zera contagem e volta a entregar", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "1", OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5" });
    await configureWebhook(ctx);
    ctx.setResponder(() => ({ status: 500 }));
    const chats = Array.from({ length: 10 }, (_, i) => `1203630000000000${String(i + 10)}@g.us`);
    for (const [index, chat] of chats.entries()) {
      await ctx.store.upsertChat(ctx.user.id, { jid: chat, name: `Grupo ${index}`, isGroup: true });
      await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent(`fail-${index}`, chat, { sender: BOB }));
    }
    await waitFor(() => ctx.calls.length === 10);
    await ctx.dispatcher.waitForIdle(ctx.user.id);
    const row = await ctx.db.query<{ enabled: boolean; consecutive_failures: number; disabled_reason: string | null; last_error: string | null }>(
      "SELECT enabled, consecutive_failures, disabled_reason, last_error FROM outbound_webhooks WHERE user_id = $1",
      [ctx.user.id],
    );
    expect(row.rows[0]).toMatchObject({
      enabled: false,
      disabled_reason: "consecutive_failures",
      last_error: "O receptor respondeu HTTP 500.",
    });
    expect(Number(row.rows[0]!.consecutive_failures)).toBe(10);
    const panel = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(panel.disabledReason).toBe("consecutive_failures");
    expect(panel.consecutiveFailures).toBe(10);

    expect(await ctx.dispatcher.reactivate(ctx.user.id)).toBe(true);
    const reactivated = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(reactivated).toMatchObject({ enabled: true, consecutiveFailures: 0, disabledReason: null, disabledAt: null });
    const before = ctx.calls.length;
    ctx.setResponder(() => ({ status: 200 }));
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("after-reactivate", chats[0]!, { sender: BOB }));
    await waitFor(() => ctx.calls.length > before);
  });

  it("limite por usuário adia sem contar falha consecutiva", async () => {
    const ctx = await setup(
      {
        OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
        OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "1",
        OUTBOUND_WEBHOOK_RATE_PER_MINUTE: "1",
        OUTBOUND_WEBHOOK_RATE_PER_HOUR: "100",
      },
      { minuteWindowMs: 80, hourWindowMs: 1000 },
    );
    await configureWebhook(ctx);
    const chatA = "120363000000000101@g.us";
    const chatB = "120363000000000102@g.us";
    await ctx.store.upsertChat(ctx.user.id, { jid: chatA, name: "A", isGroup: true });
    await ctx.store.upsertChat(ctx.user.id, { jid: chatB, name: "B", isGroup: true });
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("rate1", chatA, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 1);
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("rate2", chatB, { sender: BOB }));
    await waitFor(async () => (await ctx.dispatcher.getPanelData(ctx.user.id)).lastError === OUTBOUND_WEBHOOK_MESSAGES.rateLimited);
    expect(ctx.calls).toHaveLength(1);
    const limited = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(limited.consecutiveFailures).toBe(0);
    expect(limited.enabled).toBe(true);
    await waitFor(() => ctx.calls.length === 2, 1500);
    const delivered = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(delivered).toMatchObject({ consecutiveFailures: 0, enabled: true, lastDeliveryOk: true, lastError: null });
  });

  it("envia webhook.test sem campos de conversa, respeita limite e não soma falha nem desativa", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "1" });
    expect((await ctx.dispatcher.sendTest(ctx.user.id)).preconditionError).toBe(OUTBOUND_WEBHOOK_MESSAGES.noUrl);
    await configureWebhook(ctx);
    const secret = decryptText(KEY, (await ctx.db.query<{ secret_enc: string }>("SELECT secret_enc FROM outbound_webhooks WHERE user_id = $1", [ctx.user.id])).rows[0]!.secret_enc);
    const sent = await ctx.dispatcher.sendTest(ctx.user.id);
    expect(sent.ok).toBe(true);
    expect(ctx.calls).toHaveLength(1);
    const call = ctx.calls[0]!;
    const body = JSON.parse(call.body);
    expect(Object.keys(body).sort()).toEqual(["account_ref", "delivery_id", "event", "sent_at"]);
    expect(body.event).toBe("webhook.test");
    expect(call.headers["X-Zapiro-Event"]).toBe("webhook.test");
    expect(call.headers["X-Zapiro-Signature"]).toBe(signOutboundWebhook(secret, call.headers["X-Zapiro-Timestamp"]!, call.body));
    expect(call.body).not.toContain("chat_id");

    ctx.setResponder(() => ({ status: 500 }));
    const failed = await ctx.dispatcher.sendTest(ctx.user.id);
    expect(failed.ok).toBe(false);
    const panel = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(panel).toMatchObject({
      enabled: true,
      consecutiveFailures: 0,
      lastDeliveryOk: false,
      lastHttpStatus: 500,
      lastError: "O receptor respondeu HTTP 500.",
    });
    const rows = await ctx.db.query<{ event: string; ok: boolean }>(
      "SELECT event, ok FROM outbound_webhook_deliveries WHERE user_id = $1 ORDER BY created_at",
      [ctx.user.id],
    );
    expect(rows.rows.map((row) => row.event)).toEqual(["webhook.test", "webhook.test"]);

    await ctx.dispatcher.setEnabled(ctx.user.id, false);
    expect((await ctx.dispatcher.sendTest(ctx.user.id)).preconditionError).toBe(OUTBOUND_WEBHOOK_MESSAGES.disabled);
  });

  it("revalida SSRF no envio, não segue redirect e registra resumos fechados", async () => {
    let mode: "public" | "private" | "dns-fail" = "public";
    const ctx = await setup(
      { OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5", OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "1" },
      {
        resolverImpl: async () => {
          if (mode === "dns-fail") throw new Error("ENOTFOUND");
          return mode === "private" ? ["127.0.0.1"] : ["93.184.216.34"];
        },
      },
    );
    ctx.setResponder(() => ({ status: 302 }));
    await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });

    mode = "private";
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("ssrf1", GROUP, { sender: BOB }));
    await waitFor(async () => (await ctx.dispatcher.getPanelData(ctx.user.id)).lastError === OUTBOUND_WEBHOOK_MESSAGES.blocked);
    expect(ctx.calls).toHaveLength(0);

    mode = "dns-fail";
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("ssrf2", GROUP, { sender: BOB }));
    await waitFor(async () => (await ctx.dispatcher.getPanelData(ctx.user.id)).lastError === OUTBOUND_WEBHOOK_MESSAGES.connect);
    expect(ctx.calls).toHaveLength(0);

    mode = "public";
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("ssrf3", GROUP, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 1);
    await waitFor(async () => (await ctx.dispatcher.getPanelData(ctx.user.id)).lastError === OUTBOUND_WEBHOOK_MESSAGES.redirect);
    const panel = await ctx.dispatcher.getPanelData(ctx.user.id);
    expect(panel).toMatchObject({ lastHttpStatus: 302, lastError: OUTBOUND_WEBHOOK_MESSAGES.redirect });
    expect(ctx.calls).toHaveLength(1);
  });

  it("rotacionar gera segredo novo e invalida o anterior", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5" });
    const oldSecret = await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("rot1", GROUP, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 1);
    const first = ctx.calls[0]!;
    expect(first.headers["X-Zapiro-Signature"]).toBe(
      signOutboundWebhook(oldSecret, first.headers["X-Zapiro-Timestamp"]!, first.body),
    );
    const newSecret = await ctx.dispatcher.rotateSecret(ctx.user.id);
    expect(newSecret).not.toBe(oldSecret);
    expect(newSecret).toMatch(/^whsec_/);
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("rot2", GROUP, { sender: BOB }));
    await waitFor(() => ctx.calls.length === 2);
    const second = ctx.calls[1]!;
    expect(second.headers["X-Zapiro-Signature"]).toBe(
      signOutboundWebhook(newSecret, second.headers["X-Zapiro-Timestamp"]!, second.body),
    );
    expect(second.headers["X-Zapiro-Signature"]).not.toBe(
      signOutboundWebhook(oldSecret, second.headers["X-Zapiro-Timestamp"]!, second.body),
    );
  });

  it("wipe cancela debounce e retentativa e apaga configuração e histórico", async () => {
    const ctx = await setup({ OUTBOUND_WEBHOOK_DEBOUNCE_MS: "80", OUTBOUND_WEBHOOK_RETRY_BASE_MS: "100" });
    await configureWebhook(ctx);
    await ctx.store.upsertChat(ctx.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx.store.ingestWebhookEvent(ctx.user.id, liveEvent("wipe-debounce", GROUP, { sender: BOB }));
    await disconnectAndWipe(ctx.store, ctx.user.id);
    await sleep(140);
    expect(ctx.calls).toHaveLength(0);
    const afterWipe = await ctx.db.query<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM outbound_webhooks WHERE user_id = $1) + (SELECT COUNT(*) FROM outbound_webhook_deliveries WHERE user_id = $1) AS n",
      [ctx.user.id],
    );
    expect(Number(afterWipe.rows[0]!.n)).toBe(0);

    // Retentativa pendente também é cancelada pelo wipe.
    const ctx2 = await setup({
      OUTBOUND_WEBHOOK_DEBOUNCE_MS: "5",
      OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "4",
      OUTBOUND_WEBHOOK_RETRY_BASE_MS: "150",
    });
    await configureWebhook(ctx2);
    ctx2.setResponder(() => ({ status: 500 }));
    await ctx2.store.upsertChat(ctx2.user.id, { jid: GROUP, name: "Grupo", isGroup: true });
    await ctx2.store.ingestWebhookEvent(ctx2.user.id, liveEvent("wipe-retry", GROUP, { sender: BOB }));
    await waitFor(() => ctx2.calls.length === 1);
    await disconnectAndWipe(ctx2.store, ctx2.user.id);
    await sleep(220);
    expect(ctx2.calls).toHaveLength(1);
    const rows = await ctx2.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE user_id = $1", [ctx2.user.id]);
    expect(Number(rows.rows[0]!.n)).toBe(0);
  });
});
