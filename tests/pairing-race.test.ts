import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { startPhonePairing, startQrPairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { createWuzapiClient, WuzapiError, type WuzapiClient } from "../src/wuzapi.js";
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

/** Intervalos minúsculos para os testes não esperarem segundos. */
const FAST = {
  connectIntervalMs: 1,
  connectTimeoutMs: 500,
  qrIntervalMs: 1,
  qrTimeoutMs: 500,
  pairRetryDelaysMs: [] as readonly number[],
};

async function setup(wuzapi: WuzapiClient): Promise<{ db: Db; store: Store }> {
  const db = await createPgliteDb();
  await migrate(db);
  const cfg = testConfig();
  return { db, store: new Store(db, cfg, wuzapi, createTranscriber(cfg)) };
}

function statusOf(wuz: FakeWuzapi) {
  return { connected: wuz.connected, loggedIn: wuz.loggedIn, jid: wuz.jid };
}

describe("pareamento espera a sessão conectar", () => {
  it("startPhonePairing aguarda status().connected antes de chamar pairPhone", async () => {
    class SlowConnect extends FakeWuzapi {
      statusCalls = 0;
      pairCalls = 0;
      connectedWhenPaired: boolean[] = [];

      override async connect(): Promise<void> {
        // O connect HTTP responde antes do WebSocket abrir: ainda não está conectado.
      }

      override async status() {
        this.statusCalls += 1;
        if (this.statusCalls >= 3) this.connected = true;
        return statusOf(this);
      }

      override async pairPhone(_token: string, phone: string): Promise<string> {
        this.pairCalls += 1;
        this.connectedWhenPaired.push(this.connected);
        this.lastPairPhone = phone;
        return "ABCD1234";
      }
    }

    const wuz = new SlowConnect();
    const { db, store } = await setup(wuz);
    const user = await store.ensureUser("slow@example.com");

    const { code } = await startPhonePairing(store, store.config, user.id, "5511999999999", FAST);

    expect(code).toBe("ABCD-1234");
    expect(wuz.statusCalls).toBeGreaterThanOrEqual(3);
    expect(wuz.pairCalls).toBe(1);
    expect(wuz.connectedWhenPaired).toEqual([true]);
    expect(wuz.lastPairPhone).toBe("5511999999999");
    await db.close();
  });

  it("startPhonePairing tenta de novo pairPhone em erro transitório 500", async () => {
    class FlakyPair extends FakeWuzapi {
      pairAttempts = 0;
      connectCalls = 0;

      override async connect(): Promise<void> {
        this.connectCalls += 1;
        this.connected = true;
      }

      override async pairPhone(_token: string, phone: string): Promise<string> {
        this.pairAttempts += 1;
        if (this.pairAttempts < 3) {
          throw new WuzapiError(
            "WuzAPI /session/pairphone falhou: 500 no session",
            500,
            "/session/pairphone",
          );
        }
        this.lastPairPhone = phone;
        return "ABCD1234";
      }
    }

    const wuz = new FlakyPair();
    const { db, store } = await setup(wuz);
    const user = await store.ensureUser("flaky@example.com");

    const { code } = await startPhonePairing(store, store.config, user.id, "5511999999999", {
      ...FAST,
      pairRetryDelaysMs: [1, 1],
    });

    expect(code).toBe("ABCD-1234");
    expect(wuz.pairAttempts).toBe(3);
    // Reconecta entre as tentativas para garantir a sessão aberta.
    expect(wuz.connectCalls).toBe(3);
    expect(wuz.lastPairPhone).toBe("5511999999999");
    await db.close();
  });

  it("reconecta com connect retornando 409 e pareia em seguida", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      const respond = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      switch (path) {
        case "/admin/users":
          return respond(200, { success: true, data: { id: "1" } });
        case "/webhook":
        case "/session/history":
          return respond(200, { success: true });
        case "/session/connect":
          return respond(409, { success: false, error: "already logged in" });
        case "/session/status":
          return respond(200, { success: true, data: { connected: true, loggedIn: true } });
        case "/session/pairphone":
          return respond(200, { success: true, data: { LinkingCode: "WXYZ9876" } });
        default:
          return respond(404, { success: false, error: "not found" });
      }
    }) as typeof fetch;

    const client = createWuzapiClient("http://wuzapi.test", "admin", fakeFetch);
    const { db, store } = await setup(client);
    const user = await store.ensureUser("reconnect@example.com");

    const { code } = await startPhonePairing(store, store.config, user.id, "5511999999999");

    expect(code).toBe("WXYZ-9876");
    const connectAt = calls.indexOf("/session/connect");
    const statusAt = calls.indexOf("/session/status");
    const pairAt = calls.indexOf("/session/pairphone");
    expect(connectAt).toBeGreaterThan(-1);
    expect(connectAt).toBeLessThan(statusAt);
    expect(statusAt).toBeLessThan(pairAt);
    await db.close();
  });

  it("startQrPairing aguarda connected e faz polling até obter o QR", async () => {
    class SlowQr extends FakeWuzapi {
      statusCalls = 0;
      qrCalls = 0;

      override async connect(): Promise<void> {
        // Sessão ainda abrindo.
      }

      override async status() {
        this.statusCalls += 1;
        if (this.statusCalls >= 2) this.connected = true;
        return statusOf(this);
      }

      override async qr(): Promise<string | null> {
        this.qrCalls += 1;
        return this.qrCalls >= 3 ? "data:image/png;base64,zzz" : null;
      }
    }

    const wuz = new SlowQr();
    const { db, store } = await setup(wuz);
    const user = await store.ensureUser("qr-slow@example.com");

    const { qr } = await startQrPairing(store, store.config, user.id, FAST);

    expect(qr).toBe("data:image/png;base64,zzz");
    expect(wuz.statusCalls).toBe(2);
    expect(wuz.qrCalls).toBe(3);
    await db.close();
  });
});
