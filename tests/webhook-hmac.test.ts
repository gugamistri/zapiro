import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { ensureWuzapiUser, refreshConnection } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { SIGNED_WEBHOOK_PREFIX, signedWebhookId, webhookIdForAccount } from "../src/webhook-auth.js";
import { syncWebhooks } from "../src/webhook-migration.js";
import { createWuzapiClient, WuzapiError } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

let db: Db;
let store: Store;
let wuz: FakeWuzapi;
let server: Server | undefined;
let base: string;
let config: AppConfig;

async function openServer() {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return { srv, port };
}

async function start(overrides: Partial<AppConfig> = {}, authenticatedLimit?: number) {
  if (server) await closeServer();
  const probe = await openServer();
  base = `http://127.0.0.1:${probe.port}`;
  const cfg: AppConfig = {
    ...config,
    publicBaseUrl: base,
    webhookPublicUrl: "http://app.test/webhooks/wuzapi",
    ...overrides,
  };
  config = cfg;
  store = new Store(db, config, wuz, createTranscriber(config));
  const app = createApp({
    config,
    store,
    auth: createTestAuth(),
    ...(authenticatedLimit ? { rateLimit: { limits: { webhook: { windowMs: 60_000, max: authenticatedLimit } } } } : {}),
  });
  probe.srv.on("request", app);
  server = probe.srv;
}

async function closeServer() {
  const current = server;
  if (!current) return;
  server = undefined;
  current.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => current.close((err) => (err ? reject(err) : resolve())));
}

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  wuz = new FakeWuzapi();
  config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  await start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeServer();
  await db.close();
});

async function newAccount(email = "nova@example.com") {
  const user = await store.ensureUser(email);
  const { token } = await ensureWuzapiUser(store, config, user.id);
  const url = new URL(wuz.webhooks.get(token)!);
  return { userId: user.id, token, url, key: wuz.webhookHmacKeys.get(token)! };
}

async function legacyAccount(email = "antiga@example.com", status = "connected") {
  const user = await store.ensureUser(email);
  const token = `token-ficticio-${user.id}`;
  const secret = `segredo-ficticio-${user.id}`;
  await db.query(
    `INSERT INTO wa_accounts (user_id, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status)
     VALUES ($1,$2,$3,$4,$5)`,
    [user.id, `wuz-${user.id}`, encryptText(config.messageEncryptionKey, token), sha256Hex(secret), status],
  );
  wuz.webhooks.set(token, `http://app.test/webhooks/wuzapi?secret=${secret}`);
  return { userId: user.id, token, secret };
}

function sign(body: string, key: string): string {
  return createHmac("sha256", key).update(body).digest("hex");
}

function localUrl(url: string | URL): string {
  const parsed = new URL(String(url));
  return base + parsed.pathname + parsed.search;
}

async function post(url: string | URL, options: { key?: string; signature?: string; body?: string; contentType?: string } = {}) {
  const body = options.body ?? JSON.stringify({ type: "Ping" });
  const headers: Record<string, string> = { "content-type": options.contentType ?? "application/json" };
  if (options.key) headers["x-hmac-signature"] = sign(body, options.key);
  if (options.signature !== undefined) headers["x-hmac-signature"] = options.signature;
  return fetch(localUrl(url), { method: "POST", headers, body });
}

describe("webhook assinado com HMAC por conta", () => {
  it("cria conta sem segredo na URL e aceita somente a assinatura correta", async () => {
    const a = await newAccount();
    expect(a.url.searchParams.has("secret")).toBe(false);
    const account = (await store.getAccount(a.userId))!;
    const id = signedWebhookId(account)!;
    expect(a.url.search).toBe(`?account=${id}`);
    expect(a.key.length).toBeGreaterThanOrEqual(32);
    expect(a.url.toString()).not.toContain(a.key);

    const body = '{ "type": "Disconnected", "extra": "ação <&>" }';
    await db.query("UPDATE wa_accounts SET status='connected' WHERE user_id=$1", [a.userId]);
    expect((await post(a.url, { key: a.key, body })).status).toBe(200);
    expect((await store.getAccount(a.userId))!.status).toBe("disconnected");

    expect((await post(a.url)).status).toBe(401);
    expect((await post(a.url, { signature: "invalida" })).status).toBe(401);
    expect((await post(a.url, { signature: "0".repeat(64) })).status).toBe(401);
    expect((await post(a.url, {
      body: JSON.stringify({ type: "Connected" }),
      signature: sign(body, a.key),
    })).status).toBe(401);
    expect((await post(a.url, { key: a.key, contentType: "text/plain" })).status).toBe(401);
    expect((await store.getAccount(a.userId))!.status).toBe("disconnected");
  });

  it("isola contas e recusa identificadores desconhecidos ou ambíguos", async () => {
    const a = await newAccount("a@example.com");
    const b = await newAccount("b@example.com");
    expect(a.key).not.toBe(b.key);
    expect((await post(a.url, { key: b.key })).status).toBe(401);
    expect((await post(`${base}/webhooks/wuzapi?account=${"f".repeat(32)}`, { key: a.key })).status).toBe(401);
    expect((await post(`${a.url.toString()}&account=${a.url.searchParams.get("account")}`, { key: a.key })).status).toBe(401);
    expect((await post(`${a.url.toString()}&secret=qualquer`, { key: a.key })).status).toBe(401);
    const id = a.url.searchParams.get("account")!;
    expect((await post(`${base}/webhooks/wuzapi?secret=${id}`)).status).toBe(401);
  });

  it("não consome o limite da conta com assinatura inválida e bloqueia falhas repetidas", async () => {
    await start({}, 1);
    const a = await newAccount();
    expect((await post(a.url, { signature: "0".repeat(64) })).status).toBe(401);
    expect((await post(a.url, { key: a.key })).status).toBe(200);
    expect((await post(a.url, { key: a.key })).status).toBe(429);
    for (let i = 0; i < 29; i++) {
      expect((await post(a.url, { signature: "0".repeat(64) })).status).toBe(401);
    }
    expect((await post(a.url, { key: a.key })).status).toBe(429);
  });

  it("migra todas as contas, invalida o segredo antigo e é idempotente após reinício", async () => {
    const accounts = [
      await legacyAccount("um@example.com", "connected"),
      await legacyAccount("dois@example.com", "pairing"),
      await legacyAccount("tres@example.com", "disconnected"),
    ];
    const legacyUrl = (secret: string) => `${base}/webhooks/wuzapi?secret=${secret}`;
    for (const a of accounts) expect((await post(legacyUrl(a.secret))).status).toBe(200);

    const [first, concurrent] = await Promise.all([syncWebhooks(store), syncWebhooks(store)]);
    expect(first).toEqual({ migrated: 3, failed: 0 });
    expect(concurrent).toEqual(first);

    const snapshot = [];
    for (const a of accounts) {
      const url = wuz.webhooks.get(a.token)!;
      const key = wuz.webhookHmacKeys.get(a.token)!;
      expect(url).toMatch(/^http:\/\/app\.test\/webhooks\/wuzapi\?account=[0-9a-f]{32}$/);
      expect(url).not.toContain(a.secret);
      expect(key).not.toBe(a.secret);
      expect((await post(legacyUrl(a.secret))).status).toBe(401);
      expect((await post(url)).status).toBe(401);
      expect((await post(url, { key })).status).toBe(200);
      const stored = (await store.getAccount(a.userId))!.webhook_secret_hash;
      expect(stored.startsWith(SIGNED_WEBHOOK_PREFIX)).toBe(true);
      snapshot.push({ url, key, stored });
    }

    const writes = wuz.webhookWrites;
    expect(await syncWebhooks(store)).toEqual({ migrated: 0, failed: 0 });
    const restarted = new Store(db, config, wuz, createTranscriber(config));
    expect(await syncWebhooks(restarted)).toEqual({ migrated: 0, failed: 0 });
    expect(wuz.webhookWrites).toBe(writes);
    for (const [i, a] of accounts.entries()) {
      expect({
        url: wuz.webhooks.get(a.token),
        key: wuz.webhookHmacKeys.get(a.token),
        stored: (await store.getAccount(a.userId))!.webhook_secret_hash,
      }).toEqual(snapshot[i]);
    }
  });

  it("mantém o webhook antigo se o WuzAPI falhar e tenta de novo depois", async () => {
    const failing = await legacyAccount("falha@example.com");
    const ok = await legacyAccount("ok@example.com");
    const original = wuz.setWebhookHmac.bind(wuz);
    const spy = vi.spyOn(wuz, "setWebhookHmac").mockImplementation(async (token, key) => {
      if (token === failing.token) {
        throw new WuzapiError(`falha em http://app.test/?secret=${failing.secret}`, 500, "/session/hmac/config");
      }
      return original(token, key);
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await syncWebhooks(store)).toEqual({ migrated: 1, failed: 1 });
    expect((await post(`${base}/webhooks/wuzapi?secret=${failing.secret}`)).status).toBe(200);
    expect((await post(`${base}/webhooks/wuzapi?secret=${ok.secret}`)).status).toBe(401);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(failing.secret);

    spy.mockRestore();
    expect(await syncWebhooks(store)).toEqual({ migrated: 1, failed: 0 });
    expect((await post(`${base}/webhooks/wuzapi?secret=${failing.secret}`)).status).toBe(401);
  });

  it("aceita o webhook novo durante interrupção antes de concluir a migração", async () => {
    const a = await legacyAccount();
    const original = wuz.setWebhook.bind(wuz);
    vi.spyOn(wuz, "setWebhook").mockImplementationOnce(async (token, url) => {
      await original(token, url);
      throw new Error("interrupção simulada");
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await syncWebhooks(store)).toEqual({ migrated: 0, failed: 1 });

    const url = wuz.webhooks.get(a.token)!;
    const key = wuz.webhookHmacKeys.get(a.token)!;
    expect((await post(url, { key })).status).toBe(200);
    expect((await post(url)).status).toBe(401);
    expect((await post(`${base}/webhooks/wuzapi?secret=${a.secret}`)).status).toBe(200);

    const restarted = new Store(db, config, wuz, createTranscriber(config));
    expect(await syncWebhooks(restarted)).toEqual({ migrated: 1, failed: 0 });
    expect(wuz.webhooks.get(a.token)).toBe(url);
    expect((await store.getAccount(a.userId))!.webhook_secret_hash).toBe(
      SIGNED_WEBHOOK_PREFIX + new URL(url).searchParams.get("account"),
    );
    expect((await post(`${base}/webhooks/wuzapi?secret=${a.secret}`)).status).toBe(401);
  });

  it("repara configuração ausente e serializa a atualização da assinatura de eventos", async () => {
    const a = await legacyAccount();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    vi.spyOn(wuz, "ensureHistorySyncSubscription").mockImplementation(async () => {
      order.push("history-start");
      await gate;
      order.push("history-end");
      return false;
    });
    const original = wuz.setWebhookHmac.bind(wuz);
    vi.spyOn(wuz, "setWebhookHmac").mockImplementation(async (token, key) => {
      order.push("hmac");
      await original(token, key);
    });
    wuz.connected = true;
    const refresh = refreshConnection(store, a.userId, { sync: false });
    await vi.waitFor(() => expect(order).toEqual(["history-start"]));
    const migration = syncWebhooks(store);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["history-start"]);
    release();
    await Promise.all([refresh, migration]);
    expect(order).toEqual(["history-start", "history-end", "hmac"]);

    const key = wuz.webhookHmacKeys.get(a.token);
    wuz.webhookHmacKeys.delete(a.token);
    wuz.webhooks.set(a.token, `http://app.test/webhooks/wuzapi?secret=${a.secret}`);
    const restarted = new Store(db, config, wuz, createTranscriber(config));
    expect(await syncWebhooks(restarted)).toEqual({ migrated: 0, failed: 0 });
    expect(wuz.webhookHmacKeys.get(a.token)).toBe(key);
    const account = (await store.getAccount(a.userId))!;
    expect(wuz.webhooks.get(a.token)).toBe(
      `http://app.test/webhooks/wuzapi?account=${webhookIdForAccount(config.messageEncryptionKey, account)}`,
    );
  });

  it("preserva a validação antiga de HMAC global apenas durante a transição", async () => {
    await start({ wuzapiHmacKey: "chave-global-ficticia-de-teste-123456" });
    const a = await legacyAccount();
    const url = `${base}/webhooks/wuzapi?secret=${a.secret}`;
    expect((await post(url)).status).toBe(401);
    expect((await post(url, { key: config.wuzapiHmacKey! })).status).toBe(200);
    await syncWebhooks(store);
    expect((await post(wuz.webhooks.get(a.token)!, { key: wuz.webhookHmacKeys.get(a.token)! })).status).toBe(200);
  });

  it("usa os endpoints HMAC do WuzAPI 1.1.2 sem alterar eventos assinados", async () => {
    const calls: Array<{ path: string; method: string; body: Record<string, unknown> | null; token: string | null }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? "GET";
      calls.push({
        path,
        method,
        body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null,
        token: new Headers(init?.headers).get("token"),
      });
      if (path === "/session/hmac/config" && method === "GET") {
        return new Response(JSON.stringify({ hmac_key: "***" }), { status: 200 });
      }
      if (path === "/webhook" && method === "GET") {
        return new Response(JSON.stringify({ success: true, data: { webhook: "http://app.test/webhooks/wuzapi", subscribe: ["Message"] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, data: { id: "42" } }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi.test", "admin", fakeFetch);
    const key = "k".repeat(64);
    await client.createUser({ name: "wa-teste", token: "t", webhook: "http://app.test/webhooks/wuzapi?account=x", events: "Message", hmacKey: key });
    expect(calls[0]!.body!.hmacKey).toBe(key);

    const a = await legacyAccount();
    const realStore = new Store(db, config, client, createTranscriber(config));
    expect(await syncWebhooks(realStore)).toEqual({ migrated: 1, failed: 0 });
    const hmacCall = calls.find((c) => c.path === "/session/hmac/config" && c.method === "POST")!;
    expect(hmacCall.token).toBe(a.token);
    expect(String(hmacCall.body!.hmac_key)).toMatch(/^[0-9a-f]{64}$/);
    const webhookCall = calls.find((c) => c.path === "/webhook" && c.method === "POST")!;
    expect(Object.keys(webhookCall.body!).sort()).toEqual(["webhookURL", "webhookurl"]);
    expect(String(webhookCall.body!.webhookurl)).toContain("?account=");
    expect(await client.getWebhookSecurity(a.token)).toEqual({
      webhook: "http://app.test/webhooks/wuzapi",
      hmacConfigured: true,
    });
  });
});
