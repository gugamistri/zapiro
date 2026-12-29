import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

function testConfig(): AppConfig {
  return {
    nodeEnv: "test",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:3000",
    legacyPublicBaseUrls: [],
    databaseUrl: "pglite://memory",
    redisUrl: null,
    messageEncryptionKey: Buffer.alloc(32, 9),
    clerkPublishableKey: null,
    clerkSecretKey: null,
    wuzapiBaseUrl: "http://wuzapi.test",
    wuzapiAdminToken: "admin",
    wuzapiHmacKey: null,
    webhookPublicUrl: "http://app.test/webhooks/wuzapi",
    transcribeProvider: "none",
    deepgramApiKey: null,
    openaiApiKey: null,
    openaiTranscribeModel: "whisper-1",
    transcribeUrl: null,
    transcribeModel: "Systran/faster-whisper-small",
    transcribeLanguage: "pt",
    retentionDefaultHours: 24,
    messageCachePerChatCap: 200,
    maxRecipientsPerContent: 5,
    sendWindowHours: 24,
    controllerName: "Zapiro (self-hosted)",
    privacyContactEmail: "privacy@example.com",
  };
}

interface ReadyBody {
  ok: boolean;
  checks: {
    app: { ok: boolean };
    db: { ok: boolean; latencyMs: number; error?: string };
    redis: { ok: boolean; latencyMs: number; error?: string };
    wuzapi: { ok: boolean; latencyMs: number; error?: string };
  };
}

describe("GET /health/ready", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
    const cfg = testConfig();
    wuz = new FakeWuzapi();
    store = new Store(db, cfg, wuz, createTranscriber(cfg));
    const app = createApp({ store, config: cfg, auth: createTestAuth() });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("endereço inválido");
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  async function ready(): Promise<{ response: Response; body: ReadyBody; raw: string }> {
    const response = await fetch(`${base}/health/ready`);
    const raw = await response.text();
    return { response, body: JSON.parse(raw) as ReadyBody, raw };
  }

  it("retorna 200 quando app, db, redis e wuzapi estão OK", async () => {
    const { response, body, raw } = await ready();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.ok).toBe(true);
    expect(body.checks.app).toEqual({ ok: true });
    for (const name of ["db", "redis", "wuzapi"] as const) {
      expect(body.checks[name].ok).toBe(true);
      expect(body.checks[name].error).toBeUndefined();
      expect(body.checks[name].latencyMs).toBeGreaterThanOrEqual(0);
    }
    expect(wuz.healthCheckCalls).toBe(1);
    expect(raw).not.toContain("admin");
    expect(raw).not.toContain("token");

    // O liveness continua barato e não consulta dependências.
    const live = await fetch(`${base}/health`);
    expect(live.status).toBe(200);
    await expect(live.json()).resolves.toEqual({ ok: true });
  });

  it("retorna 503 quando o wuzapi falha sem vazar URL interna ou token", async () => {
    wuz.healthCheckError = new Error(
      "connect ECONNREFUSED http://wuzapi.internal:8080/admin/users?token=super-secret-token",
    );

    const { response, body, raw } = await ready();

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.ok).toBe(false);
    expect(body.checks.wuzapi).toMatchObject({ ok: false, error: "unavailable" });
    expect(body.checks.db.ok).toBe(true);
    expect(body.checks.redis.ok).toBe(true);

    for (const secret of ["wuzapi.internal", "super-secret-token", "ECONNREFUSED", "http://", "/admin/users"]) {
      expect(raw).not.toContain(secret);
    }
  });

  it("retorna 503 quando o banco falha sem vazar credenciais ou host", async () => {
    vi.spyOn(store.db, "query").mockRejectedValue(
      new Error("password authentication failed for postgres://admin:db-secret@db.internal:5432/wa"),
    );

    const { response, body, raw } = await ready();

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.checks.db).toMatchObject({ ok: false, error: "unavailable" });
    expect(body.checks.redis.ok).toBe(true);
    expect(body.checks.wuzapi.ok).toBe(true);

    for (const secret of ["postgres://", "db-secret", "db.internal", "password authentication"]) {
      expect(raw).not.toContain(secret);
    }
  });

  it("retorna 503 quando o redis responde false", async () => {
    store.messages.ping = async () => false;

    const { response, body } = await ready();

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.checks.redis).toMatchObject({ ok: false, error: "unavailable" });
    expect(body.checks.db.ok).toBe(true);
    expect(body.checks.wuzapi.ok).toBe(true);
  });

  it("retorna 503 sem vazar credenciais quando o redis lança erro", async () => {
    store.messages.ping = async () => {
      throw new Error("redis://:redis-secret@redis.internal:6379/recebeu timeout");
    };

    const { response, body, raw } = await ready();

    expect(response.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.checks.redis).toMatchObject({ ok: false, error: "unavailable" });
    expect(raw).not.toContain("redis-secret");
    expect(raw).not.toContain("redis.internal");
  });

  it("classifica TimeoutError/AbortError como timeout sem detalhes internos", async () => {
    for (const name of ["TimeoutError", "AbortError"]) {
      wuz.healthCheck = async () => {
        const error = new Error(`aborted ${name} em http://wuzapi.internal/session`);
        error.name = name;
        throw error;
      };

      const { response, body, raw } = await ready();

      expect(response.status).toBe(503);
      expect(body.ok).toBe(false);
      expect(body.checks.wuzapi).toMatchObject({ ok: false, error: "timeout" });
      expect(raw).not.toContain("wuzapi.internal");
      expect(raw).not.toContain("aborted");
    }
  });

  it("retorna 503 em timeout real e absorve a rejeição tardia do check", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let rejectLate: (error: Error) => void = () => {};
    wuz.healthCheck = () => new Promise<void>((_resolve, reject) => {
      rejectLate = reject;
    });

    try {
      const { response, body, raw } = await ready();

      // O check estourou o prazo: o cliente recebe 503 sem detalhes internos.
      expect(response.status).toBe(503);
      expect(body.ok).toBe(false);
      expect(body.checks.wuzapi).toMatchObject({ ok: false, error: "timeout" });
      expect(raw).not.toContain("wuzapi.internal");

      // A promessa do check só rejeita depois do timeout já ter respondido.
      rejectLate(new Error("falha tardia em http://wuzapi.internal/health"));
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 15_000);

  it("compartilha um único check entre requests concorrentes (single-flight)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    wuz.healthCheck = async () => {
      wuz.healthCheckCalls += 1;
      await gate;
    };

    const first = ready();
    const second = ready();
    // Espera o primeiro check começar e a segunda request entrar em voo.
    await vi.waitFor(() => expect(wuz.healthCheckCalls).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();

    const [a, b] = await Promise.all([first, second]);

    expect(a.response.status).toBe(200);
    expect(b.response.status).toBe(200);
    expect(a.body.ok).toBe(true);
    expect(b.body.ok).toBe(true);
    expect(wuz.healthCheckCalls).toBe(1);
  });
});
