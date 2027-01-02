import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppDeps } from "../src/app.js";
import { createTestAuth, safeNext, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { classifyMcpResult } from "../src/mcp.js";
import { RateLimiter, type RateLimitBucket, type RateLimitRule } from "../src/rate-limit.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

interface Ctx {
  db: Db;
  store: Store;
  server: Server;
  base: string;
}

let ctx: Ctx;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("porta inválida");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

async function listen(app: ReturnType<typeof createApp>, port: number): Promise<Server> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, new FakeWuzapi(), createTranscriber(config));
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = await listen(app, port);
  ctx = { db, store, server, base };
});

afterEach(async () => {
  ctx.server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

const CALLBACK = "http://localhost:9999/callback";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(base: string, redirectUris: string[] = [CALLBACK], extra: Record<string, unknown> = {}) {
  const res = await fetch(base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "teste",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      ...extra,
    }),
  });
  return res;
}

async function issueAuthorization(
  base: string,
  cookie: string,
  options: { scope?: string; resource?: string | null; decision?: string; clientId?: string } = {},
) {
  const clientId = options.clientId ?? ((await (await registerClient(base)).json()) as { client_id: string }).client_id;
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: options.scope ?? "mcp whatsapp.read whatsapp.send",
    ...(options.resource === null ? {} : { resource: options.resource ?? base + "/mcp" }),
  });
  const authorize = await sendAuthorizePost(base, cookie, {
    decision: options.decision ?? "allow",
    query: query.toString(),
  });
  return { authorize, clientId, verifier, query };
}

function sendAuthorizePost(base: string, cookie: string, body: Record<string, string>) {
  return fetch(base + "/oauth/authorize", {
    method: "POST",
    headers: {
      cookie,
      origin: new URL(base).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
    redirect: "manual",
  });
}

async function exchangeCode(
  base: string,
  clientId: string,
  code: string,
  verifier: string,
  redirectUri = CALLBACK,
) {
  return fetch(base + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: base + "/mcp",
    }),
  });
}

async function accessToken(base: string, cookie: string, scope?: string): Promise<string> {
  const { authorize, clientId, verifier } = await issueAuthorization(base, cookie, { scope });
  const location = authorize.headers.get("location");
  if (!location) throw new Error(`authorize falhou ${authorize.status}`);
  const code = new URL(location).searchParams.get("code") ?? "";
  const response = await exchangeCode(base, clientId, code, verifier);
  const json = (await response.json()) as { access_token?: string };
  if (!json.access_token) throw new Error(`token falhou ${response.status}`);
  return json.access_token;
}

async function callTool(base: string, token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as {
    result: { content: Array<{ type: string; text: string }>; isError?: boolean };
  };
  return payload.result;
}

describe("open redirect", () => {
  it("rejeita redirect_uri não registrado em GET e POST (allow e deny) sem Location", async () => {
    const clientId = ((await (await registerClient(ctx.base)).json()) as { client_id: string }).client_id;
    const unregistered = "http://localhost:9999/outro";
    const cookie = testAuthCookie("redirect@example.com");

    const get = await fetch(
      `${ctx.base}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(unregistered)}`,
      { redirect: "manual" },
    );
    expect(get.status).toBe(400);
    expect(get.headers.get("location")).toBeNull();
    expect(await get.text()).not.toContain(unregistered);

    const missing = await fetch(`${ctx.base}/oauth/authorize?client_id=${clientId}`, { redirect: "manual" });
    expect(missing.status).toBe(400);
    expect(missing.headers.get("location")).toBeNull();

    const { challenge } = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: unregistered,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    for (const decision of ["allow", "deny"]) {
      const post = await sendAuthorizePost(ctx.base, cookie, { decision, query: query.toString() });
      expect(post.status).toBe(400);
      expect(post.headers.get("location")).toBeNull();
    }
  });

  it("trata redirect_uri malformado como 400 sem lançar erro", async () => {
    await ctx.db.query(
      "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method) VALUES ($1,$2,$3,$4,$5)",
      ["bad-url", null, "Bad", JSON.stringify(["http://[::1"]), "none"],
    );
    await ctx.db.query(
      "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method) VALUES ($1,$2,$3,$4,$5)",
      ["bad-json", null, "Bad", "não-json", "none"],
    );
    const cookie = testAuthCookie("malformed@example.com");
    for (const [clientId, redirectUri] of [
      ["bad-url", "http://[::1"],
      ["bad-json", CALLBACK],
    ] as const) {
      const get = await fetch(
        `${ctx.base}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}`,
        { redirect: "manual" },
      );
      expect(get.status).toBe(400);
      expect(get.headers.get("location")).toBeNull();
      const post = await sendAuthorizePost(ctx.base, cookie, {
        decision: "deny",
        query: new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: "x".repeat(43),
          code_challenge_method: "S256",
        }).toString(),
      });
      expect(post.status).toBe(400);
      expect(post.headers.get("location")).toBeNull();
    }
  });

  it("preserva o next com :// na query quando o authorize válido pede login", async () => {
    const clientId = ((await (await registerClient(ctx.base)).json()) as { client_id: string }).client_id;
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      state: "xyz",
    });
    const res = await fetch(`${ctx.base}/oauth/authorize?${query}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith("/login?next=")).toBe(true);
    const next = new URL(location, ctx.base).searchParams.get("next") ?? "";
    const nextQuery = new URLSearchParams(next.split("?")[1] ?? "");
    expect(next.startsWith("/oauth/authorize?")).toBe(true);
    expect(nextQuery.get("client_id")).toBe(clientId);
    expect(nextQuery.get("redirect_uri")).toBe(CALLBACK);
  });
});

describe("OAuth 2.1", () => {
  it("rejeita metadados inválidos no registro", async () => {
    const cases: Array<Record<string, unknown>> = [
      { redirect_uris: ["https://example.com/cb#"] },
      { redirect_uris: ["http://evil.example/cb"] },
      { redirect_uris: ["ftp://localhost/cb"] },
      { redirect_uris: ["http://evil.com@127.0.0.1/cb"] },
      { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://example.com/cb${i}`) },
      { redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic" },
      { redirect_uris: [CALLBACK], client_name: "x".repeat(201) },
    ];
    for (const body of cases) {
      const res = await fetch(ctx.base + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_client_metadata");
    }

    const ok = await registerClient(ctx.base, ["https://example.com/cb", "http://127.0.0.1:8080/cb", "http://[::1]:8080/cb"]);
    expect(ok.status).toBe(201);
    const secretClient = await registerClient(ctx.base, [CALLBACK], { token_endpoint_auth_method: "client_secret_post" });
    expect(secretClient.status).toBe(201);
    const registered = (await secretClient.json()) as { client_secret?: string; token_endpoint_auth_method: string };
    expect(registered.token_endpoint_auth_method).toBe("client_secret_post");
    expect(registered.client_secret).toBeTruthy();
  });

  it("usa código uma única vez, com no-store na resposta de token", async () => {
    const cookie = testAuthCookie("replay@example.com");
    const { authorize, clientId, verifier } = await issueAuthorization(ctx.base, cookie);
    const location = authorize.headers.get("location");
    expect(location).toBeTruthy();
    const code = new URL(location!).searchParams.get("code") ?? "";

    const first = await exchangeCode(ctx.base, clientId, code, verifier);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("pragma")).toBe("no-cache");
    const tokens = (await first.json()) as { access_token?: string; refresh_token?: string };
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    const replay = await exchangeCode(ctx.base, clientId, code, verifier);
    expect(replay.status).toBe(400);
    expect(replay.headers.get("cache-control")).toBe("no-store");
    expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("rejeita corpo text/plain ou com campos não-string em /oauth/token com 400", async () => {
    const textPlain = await fetch(ctx.base + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "grant_type=authorization_code&client_id=x",
    });
    expect(textPlain.status).toBe(400);

    const nonString = await fetch(ctx.base + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: ["x"],
        code: "y",
        redirect_uri: CALLBACK,
        code_verifier: "z",
      }),
    });
    expect(nonString.status).toBe(400);

    const arrayRoot = await fetch(ctx.base + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(["authorization_code"]),
    });
    expect(arrayRoot.status).toBe(400);
  });

  it("valida scope e resource no authorize", async () => {
    const cookie = testAuthCookie("scope@example.com");
    const clientId = ((await (await registerClient(ctx.base)).json()) as { client_id: string }).client_id;

    const invalidScope = await issueAuthorization(ctx.base, cookie, { clientId, scope: "mcp whatsapp.admin" });
    expect(invalidScope.authorize.headers.get("location")).toContain("error=invalid_scope");

    const invalidTarget = await issueAuthorization(ctx.base, cookie, { clientId, resource: "javascript:alert(1)" });
    expect(invalidTarget.authorize.headers.get("location")).toContain("error=invalid_target");

    const fragmentTarget = await issueAuthorization(ctx.base, cookie, { clientId, resource: `${ctx.base}/mcp#x` });
    expect(fragmentTarget.authorize.headers.get("location")).toContain("error=invalid_target");
  });
});

describe("webhook, rate limit e CSRF", () => {
  it("recusa webhook sem secret ou com secret inválido sem exigir corpo grande", async () => {
    const missing = await fetch(ctx.base + "/webhooks/wuzapi", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "Message" }),
    });
    expect(missing.status).toBe(401);

    const invalid = await fetch(ctx.base + "/webhooks/wuzapi?secret=errado", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "Message" }),
    });
    expect(invalid.status).toBe(401);
  });

  it("bloqueia IP após 30 falhas de secret antes do Postgres sem consumir válidos e isolado do limiter principal", async () => {
    const user = await ctx.store.ensureUser("webhook-limit@example.com");
    await ctx.db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [user.id, null, null, "w1", "tok", sha256Hex("segredo-valido")],
    );

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const app = createApp({
      config: { ...ctx.store.config, publicBaseUrl: base, webhookPublicUrl: `${base}/webhooks/wuzapi` },
      store: ctx.store,
      auth: createTestAuth(),
      rateLimit: {
        limits: {
          oauth_register: { windowMs: 60_000, max: 1 },
          mcp: { windowMs: 60_000, max: 1 },
        },
      },
    } satisfies AppDeps);
    const server = await listen(app, port);
    const spy = vi.spyOn(ctx.store, "findAccountByWebhookSecret");
    const consumed: Array<{ limiter: RateLimiter; bucket: RateLimitBucket; identity: string }> = [];
    const originalConsume = RateLimiter.prototype.consume;
    const consumeSpy = vi.spyOn(RateLimiter.prototype, "consume").mockImplementation(function (
      this: RateLimiter,
      bucket: RateLimitBucket,
      identity: string,
      fallback?: RateLimitRule,
    ) {
      consumed.push({ limiter: this, bucket, identity });
      return originalConsume.call(this, bucket, identity, fallback);
    });

    try {
      const post = (secret: string) =>
        fetch(`${base}/webhooks/wuzapi?secret=${encodeURIComponent(secret)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "Ping" }),
        });

      // Webhooks válidos consomem só o bucket da conta no limiter principal e
      // não criam entradas no limiter dedicado de falhas.
      const validCalls: Array<{ limiter: RateLimiter; bucket: RateLimitBucket; identity: string }> = [];
      for (let i = 0; i < 2; i++) {
        const before = consumed.length;
        expect((await post("segredo-valido")).status).toBe(200);
        const added = consumed.slice(before);
        expect(added).toHaveLength(1);
        expect(added[0]!.bucket).toBe("webhook");
        expect(added[0]!.identity).toBe(user.id);
        validCalls.push(added[0]!);
      }
      const mainLimiter = validCalls[0]!.limiter;

      // Limite padrão: 30 falhas por minuto, consumidas só no limiter dedicado.
      const failureLimiters = new Set<RateLimiter>();
      const lookupsBeforeFailures = spy.mock.calls.length;
      for (let i = 0; i < 30; i++) {
        const before = consumed.length;
        expect((await post(`random-${i}`)).status).toBe(401);
        const added = consumed.slice(before);
        expect(added, `falha ${i}`).toHaveLength(1);
        expect(added[0]!.bucket).toBe("webhook");
        failureLimiters.add(added[0]!.limiter);
      }
      expect(failureLimiters.size).toBe(1);
      expect(spy.mock.calls.length - lookupsBeforeFailures).toBe(30);
      const failureLimiter = [...failureLimiters][0]!;
      expect(failureLimiter).not.toBe(mainLimiter);

      // 31ª falha: IP já bloqueado devolve 429 sem tocar o Postgres nem consumir.
      const callsBeforeBlocked = spy.mock.calls.length;
      const consumedBeforeBlocked = consumed.length;
      for (let i = 0; i < 2; i++) {
        const res = await post(`random-blocked-${i}`);
        expect(res.status).toBe(429);
        expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      }
      expect(spy).toHaveBeenCalledTimes(callsBeforeBlocked);
      expect(consumed.length).toBe(consumedBeforeBlocked);

      // Buckets autenticados continuam no limiter principal (1 permitida + 429).
      const register = () =>
        fetch(base + "/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "ok", redirect_uris: [CALLBACK] }),
        });
      const beforeRegister = consumed.length;
      expect((await register()).status).toBe(201);
      const registerCall = consumed.slice(beforeRegister)[0];
      expect(registerCall?.bucket).toBe("oauth_register");
      expect(registerCall?.limiter).not.toBe(failureLimiter);
      expect((await register()).status).toBe(429);

      const beforeMcp = consumed.length;
      const mcp = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer token-invalido",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(mcp.status).not.toBe(429);
      const mcpCall = consumed.slice(beforeMcp)[0];
      expect(mcpCall?.bucket).toBe("mcp");
      expect(mcpCall?.limiter).not.toBe(failureLimiter);
    } finally {
      consumeSpy.mockRestore();
      spy.mockRestore();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("aceita mais de 30 webhooks válidos concorrentes do mesmo IP", async () => {
    const user = await ctx.store.ensureUser("webhook-burst@example.com");
    await ctx.db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [user.id, null, null, "w2", "tok", sha256Hex("segredo-burst")],
    );
    const responses = await Promise.all(
      Array.from({ length: 35 }, () =>
        fetch(`${ctx.base}/webhooks/wuzapi?secret=${encodeURIComponent("segredo-burst")}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "Ping" }),
        }),
      ),
    );
    expect(responses.map((res) => res.status)).toEqual(Array.from({ length: 35 }, () => 200));
  });

  it("limita webhooks autenticados por conta e mantém o failure limiter em 30/min", async () => {
    const user = await ctx.store.ensureUser("webhook-account-limit@example.com");
    await ctx.db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [user.id, null, null, "w3", "tok", sha256Hex("segredo-conta")],
    );
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const app = createApp({
      config: { ...ctx.store.config, publicBaseUrl: base, webhookPublicUrl: `${base}/webhooks/wuzapi` },
      store: ctx.store,
      auth: createTestAuth(),
      rateLimit: { limits: { webhook: { windowMs: 60_000, max: 2 } } },
    } satisfies AppDeps);
    const server = await listen(app, port);
    try {
      const post = (secret: string) =>
        fetch(`${base}/webhooks/wuzapi?secret=${encodeURIComponent(secret)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "Ping" }),
        });
      for (let i = 0; i < 2; i++) {
        expect((await post("segredo-conta")).status).toBe(200);
      }
      const limited = await post("segredo-conta");
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

      // Override do limite autenticado não altera o limite de falhas (30/min).
      for (let i = 0; i < 30; i++) {
        expect((await post(`random-${i}`)).status).toBe(401);
      }
      const blocked = await post("random-30");
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("aplica override de rate limit e devolve 429 com Retry-After", async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const app = createApp({
      config: { ...ctx.store.config, publicBaseUrl: base, webhookPublicUrl: `${base}/webhooks/wuzapi` },
      store: ctx.store,
      auth: createTestAuth(),
      rateLimit: { limits: { oauth_register: { windowMs: 60_000, max: 1 } } },
    } satisfies AppDeps);
    const server = await listen(app, port);
    try {
      const register = () =>
        fetch(base + "/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "limite", redirect_uris: [CALLBACK] }),
        });
      expect((await register()).status).toBe(201);
      const limited = await register();
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("bloqueia POST cross-origin ou sem Origin/Referer e mantém same-origin", async () => {
    const cookie = testAuthCookie("csrf@example.com");
    const origin = new URL(ctx.base).origin;

    const crossOrigin = await fetch(ctx.base + "/wipe", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
      redirect: "manual",
    });
    expect(crossOrigin.status).toBe(403);

    const missing = await fetch(ctx.base + "/wipe", {
      method: "POST",
      headers: { cookie },
      redirect: "manual",
    });
    expect(missing.status).toBe(403);

    const sameSite = await fetch(ctx.base + "/logout", {
      method: "POST",
      headers: { cookie, origin, "sec-fetch-site": "same-site" },
      redirect: "manual",
    });
    expect(sameSite.status).toBe(403);

    const fetchSiteOnly = await fetch(ctx.base + "/logout", {
      method: "POST",
      headers: { cookie, "sec-fetch-site": "same-origin" },
      redirect: "manual",
    });
    expect(fetchSiteOnly.status).toBe(302);

    const sameOriginUnauth = await fetch(ctx.base + "/wipe", {
      method: "POST",
      headers: { origin },
      redirect: "manual",
    });
    expect(sameOriginUnauth.status).toBe(302);
    expect(sameOriginUnauth.headers.get("location")).toBe(
      `/login?next=${encodeURIComponent("/?tab=privacidade&notice=wipe_session_renewed#privacy-control")}`,
    );
  });

  it("não usa X-Forwarded-Host para passar pelo allowlist de Host", async () => {
    const port = Number(new URL(ctx.base).port);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/health",
          headers: { host: "evil.example", "x-forwarded-host": "127.0.0.1" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });
});

describe("MCP scopes, headers e limites", () => {
  it("falha tools de dados sem o scope necessário e registra insufficient_scope", async () => {
    const cookie = testAuthCookie("scopes@example.com");
    const token = await accessToken(ctx.base, cookie, "mcp whatsapp.read");
    const sent = await callTool(ctx.base, token, "send_message", { chat_id: "5511911111111@s.whatsapp.net", text: "oi" });
    expect(sent.isError).toBe(true);
    expect(sent.content[0]?.text).toContain("Escopo insuficiente");
    expect(
      classifyMcpResult("send_message", { content: [{ type: "text", text: sent.content[0]?.text ?? "" }], isError: true }).errorCode,
    ).toBe("insufficient_scope");

    const sendOnlyToken = await accessToken(ctx.base, cookie, "mcp whatsapp.send");
    for (const [tool, args] of [
      ["list_chats", {}],
      ["get_messages", { chat_id: "5511911111111@s.whatsapp.net" }],
      ["search_messages", { query: "oi" }],
      ["sync_chat_history", { chat_id: "5511911111111@s.whatsapp.net" }],
    ] as const) {
      const result = await callTool(ctx.base, sendOnlyToken, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]?.text, tool).toContain("Escopo insuficiente");
    }
  });

  it("mantém compatibilidade com token legado de escopo apenas mcp", async () => {
    const cookie = testAuthCookie("legacy-mcp@example.com");
    const token = await accessToken(ctx.base, cookie, "mcp");
    const listed = await callTool(ctx.base, token, "list_chats", {});
    expect(listed.isError).not.toBe(true);
    expect(listed.content[0]?.text).not.toContain("Escopo insuficiente");
    const sent = await callTool(ctx.base, token, "send_message", { chat_id: "5511911111111@s.whatsapp.net", text: "oi" });
    expect(sent.content[0]?.text).not.toContain("Escopo insuficiente");
    expect(sent.content[0]?.text).toContain("Só é possível enviar");
  });

  it("falha fechado quando o token não tem escopos", async () => {
    const user = await ctx.store.ensureUser("empty-scope@example.com");
    const token = "token-sem-escopos";
    await ctx.db.query(
      `INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at, refresh_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, NOW() + INTERVAL '1 hour', NOW() + INTERVAL '30 days')`,
      [sha256Hex(token), sha256Hex("refresh-sem-escopos"), "client-empty", user.id, ctx.base + "/mcp", ""],
    );
    for (const [name, args] of [
      ["list_chats", {}],
      ["send_message", { chat_id: "5511911111111@s.whatsapp.net", text: "oi" }],
    ] as const) {
      const res = await fetch(ctx.base + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(res.status, name).toBe(403);
      expect(await res.text(), name).toContain("insufficient_scope");
    }
  });

  it("envia os headers de segurança e HSTS só quando HTTPS/secure", async () => {
    const res = await fetch(ctx.base + "/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("strict-transport-security")).toBeNull();

    const secure = await fetch(ctx.base + "/health", { headers: { "x-forwarded-proto": "https" } });
    expect(secure.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
  });
});

describe("revisão: variações de rota e redirecionamento pós-login", () => {
  it("aplica CSRF em rotas com barra final ou maiúsculas", async () => {
    const cookie = testAuthCookie("variantes@example.com");
    for (const path of [
      "/wipe/",
      "/WIPE",
      "/Logout/",
      "/OAUTH/AUTHORIZE/",
      "/settings/outbound-webhook/test/",
      "/SETTINGS/OUTBOUND-WEBHOOK/TEST",
    ]) {
      const res = await fetch(ctx.base + path, {
        method: "POST",
        headers: { cookie, origin: "https://evil.example" },
        redirect: "manual",
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "origem não permitida" });
    }
  });

  it("compartilha o rate limit entre variações da mesma rota", async () => {
    for (let i = 0; i < 20; i++) {
      const res = await registerClient(ctx.base);
      expect(res.status).toBe(201);
    }
    for (const path of ["/oauth/register/", "/OAUTH/REGISTER"]) {
      const res = await fetch(ctx.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
      });
      expect(res.status).toBe(429);
    }
  });

  it("rejeita caracteres de controle no destino pós-login", () => {
    for (const value of ["/\t/example.com", "/\n/example.com", "/\r/example.com", "/\u0000/example.com"]) {
      expect(safeNext(value)).toBe("/");
    }
    expect(safeNext("/oauth/authorize?redirect_uri=https%3A%2F%2Fexample.com")).toBe(
      "/oauth/authorize?redirect_uri=https%3A%2F%2Fexample.com",
    );
  });

  it("aceita os next gerados pelo servidor com query e hash e não ecoa next hostil no login", async () => {
    const generated = [
      "/?tab=privacidade&notice=outbound_session_renewed#outbound-webhook",
      "/?tab=privacidade&notice=sync_history_session_renewed#sync-history",
      "/?tab=privacidade&notice=cache_session_renewed#privacy-control",
      "/?tab=privacidade&notice=wipe_session_renewed#privacy-control",
      "/?tab=privacidade&notice=mode_session_renewed#privacy-mode",
      "/?tab=privacidade&notice=retention_session_renewed#privacy-retention",
      "/?tab=privacidade&notice=feedback_session_renewed#privacy-feedback",
    ];
    for (const value of generated) {
      expect(safeNext(value)).toBe(value);
    }

    const hostile: Array<[string, string]> = [
      ["https://evil.example/x", "evil.example"],
      ["//evil.example/x", "evil.example"],
      ["/\\evil.example", "evil.example"],
      ["/\t/control.example", "control.example"],
      ["/\n/control.example", "control.example"],
      ["/\r/control.example", "control.example"],
      ["/\u0000/control.example", "control.example"],
    ];
    for (const [value, marker] of hostile) {
      expect(safeNext(value)).toBe("/");
      const res = await fetch(`${ctx.base}/login?next=${encodeURIComponent(value)}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html, value).not.toContain(marker);
    }
  });
});
