import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { decryptText, keyedHash } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import {
  createMessageCache,
  MemoryMessageCache,
  RedisMessageCache,
  type MessageCache,
} from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { messageCapForRetention, normalizeRetentionHours, RETENTION_HOUR_OPTIONS, Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { createWuzapiClient } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const KEY = Buffer.from("a".repeat(64), "hex");

function config(extra: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "test", MESSAGE_ENCRYPTION_KEY: "a".repeat(64), TRANSCRIBE_PROVIDER: "none", ...extra });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function setup(cache?: MessageCache, extra: Record<string, string> = {}) {
  const db = await createPgliteDb();
  await migrate(db, { encryptionKey: KEY });
  const wuz = new FakeWuzapi();
  const cfg = config(extra);
  const store = new Store(db, cfg, wuz, createTranscriber(cfg), cache);
  return { db, wuz, store, cfg };
}

async function connect(store: Store, wuz: FakeWuzapi, email: string, phone = "5511999999999") {
  const user = await store.ensureUser(email);
  await startPhonePairing(store, store.config, user.id, phone);
  wuz.loggedIn = true;
  wuz.connected = true;
  await store.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  return user;
}

function msg(waId: string, chatJid: string, text: string, sentAt = new Date(), extra: Partial<{ isGroup: boolean; kind: "text" | "audio" }> = {}) {
  return {
    waId,
    chatJid,
    senderJid: chatJid,
    senderName: "Lia",
    fromMe: false,
    isGroup: extra.isGroup ?? chatJid.endsWith("@g.us"),
    kind: extra.kind ?? ("text" as const),
    text,
    sentAt,
    media: null,
  };
}

/** Varre todas as tabelas e devolve o conteúdo como texto para procurar vazamentos. */
async function dumpDatabase(db: Db): Promise<string> {
  const tables = await db.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
  );
  let out = "";
  for (const { table_name } of tables.rows) {
    const rows = await db.query(`SELECT * FROM "${table_name}"`);
    out += `${table_name}:${JSON.stringify(rows.rows)}\n`;
  }
  return out;
}

async function columns(db: Db, table: string): Promise<string[]> {
  const result = await db.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
    [table],
  );
  return result.rows.map((r) => r.column_name).sort();
}

// ---------------------------------------------------------------------------

describe("cache efêmero em memória", () => {
  it("criptografa, respeita TTL e limite por conversa", async () => {
    let now = 1_000_000;
    const cache = new MemoryMessageCache(() => now);
    const base = { userId: "u1", chatHash: "c1", payload: "v1.cripto", sentAtMs: now };
    expect(await cache.put({ ...base, waId: "a", expiresAtMs: now + 1000 }, 3)).toBe(true);
    expect(await cache.put({ ...base, waId: "a", expiresAtMs: now + 1000 }, 3)).toBe(false); // dedupe
    for (const [i, id] of ["b", "c", "d"].entries()) {
      await cache.put({ ...base, waId: id, sentAtMs: now + i + 1, expiresAtMs: now + 5000 }, 3);
    }
    const list = await cache.listChat("u1", "c1", 10);
    expect(list.map((e) => e.waId)).toEqual(["d", "c", "b"]);
    expect(list.every((e) => e.payload === "v1.cripto")).toBe(true);
    now += 5001;
    expect(await cache.listChat("u1", "c1", 10)).toHaveLength(0);
    expect(await cache.get("u1", "c1", "d")).toBeNull();
  });

  it("trimChat remove as mais antigas acima do cap e devolve as removidas", async () => {
    const now = 1_000_000;
    const cache = new MemoryMessageCache(() => now);
    for (const [i, id] of ["a", "b", "c", "d"].entries()) {
      await cache.put(
        { userId: "trim", chatHash: "c", waId: id, payload: "p", sentAtMs: now + i, expiresAtMs: now + 60_000 },
        10,
      );
    }
    const removed = await cache.trimChat("trim", "c", 2);
    expect(removed.map((e) => e.waId).sort()).toEqual(["a", "b"]);
    expect((await cache.listChat("trim", "c", 10)).map((e) => e.waId)).toEqual(["d", "c"]);
    expect(await cache.listUser("trim")).toHaveLength(2);
  });

  it("clearUser, retimeUser e isolamento por conta", async () => {
    const cache = new MemoryMessageCache();
    const now = Date.now();
    await cache.put({ userId: "u1", chatHash: "c", waId: "m1", payload: "p", sentAtMs: now - 2 * 3600_000, expiresAtMs: now + 3600_000 }, 10);
    await cache.put({ userId: "u1", chatHash: "c", waId: "m2", payload: "p", sentAtMs: now, expiresAtMs: now + 3600_000 }, 10);
    await cache.put({ userId: "u2", chatHash: "c", waId: "m3", payload: "p", sentAtMs: now, expiresAtMs: now + 3600_000 }, 10);
    expect(await cache.retimeUser("u1", 3600_000, now)).toBe(1);
    expect((await cache.listUser("u1", 10)).map((e) => e.waId)).toEqual(["m2"]);
    expect(await cache.clearUser("u1")).toBe(1);
    expect(await cache.listUser("u1", 10)).toHaveLength(0);
    expect(await cache.listUser("u2", 10)).toHaveLength(1);
  });

  it("sem REDIS_URL usa memória; config lê REDIS_URL, retenção em horas e limite por conversa", async () => {
    expect((await createMessageCache(null)).kind).toBe("memory");
    const cfg = config({ REDIS_URL: "redis://redis:6379", RETENTION_DEFAULT_HOURS: "6", MESSAGE_CACHE_PER_CHAT_CAP: "50" });
    expect(cfg.redisUrl).toBe("redis://redis:6379");
    expect(cfg.retentionDefaultHours).toBe(6);
    expect(cfg.messageCachePerChatCap).toBe(50);
    expect(config().retentionDefaultHours).toBe(24);
    expect(config({ RETENTION_DEFAULT_HOURS: "168" }).retentionDefaultHours).toBe(168);
    expect(config({ RETENTION_DEFAULT_HOURS: "72" }).retentionDefaultHours).toBe(72);
    expect(config({ RETENTION_DEFAULT_HOURS: "120" }).retentionDefaultHours).toBe(120);
    expect(config({ RETENTION_DEFAULT_HOURS: "7" }).retentionDefaultHours).toBe(24);
    expect(config({ RETENTION_DEFAULT_HOURS: "48" }).retentionDefaultHours).toBe(24);
  });

  it("normaliza a retenção para 1, 6, 24, 72, 120 ou 168 horas (padrão 24)", () => {
    expect(RETENTION_HOUR_OPTIONS).toEqual([1, 6, 24, 72, 120, 168]);
    expect(normalizeRetentionHours(1)).toBe(1);
    expect(normalizeRetentionHours("6")).toBe(6);
    expect(normalizeRetentionHours(24)).toBe(24);
    expect(normalizeRetentionHours(72)).toBe(72);
    expect(normalizeRetentionHours("120")).toBe(120);
    expect(normalizeRetentionHours(168)).toBe(168);
    expect(normalizeRetentionHours("168")).toBe(168);
    expect(normalizeRetentionHours("7")).toBe(24);
    expect(normalizeRetentionHours("48")).toBe(24);
    expect(normalizeRetentionHours(null)).toBe(24);
  });

  it("escala o cap por conversa com a retenção: base 200 vira 200/600/1000/1400", () => {
    expect(messageCapForRetention(200, 1)).toBe(200);
    expect(messageCapForRetention(200, 6)).toBe(200);
    expect(messageCapForRetention(200, 24)).toBe(200);
    expect(messageCapForRetention(200, 72)).toBe(600);
    expect(messageCapForRetention(200, 120)).toBe(1000);
    expect(messageCapForRetention(200, 168)).toBe(1400);
    expect(messageCapForRetention(100, 1)).toBe(100);
    expect(messageCapForRetention(100, 24)).toBe(100);
    expect(messageCapForRetention(100, 72)).toBe(300);
    expect(messageCapForRetention(100, 120)).toBe(500);
    expect(messageCapForRetention(100, 168)).toBe(700);
    expect(messageCapForRetention(200, 168, 200)).toBe(1600);
  });
});

// ---------------------------------------------------------------------------

async function sharedStoreSuite(label: string, makeCache: () => Promise<MessageCache>) {
  describe(`fluxo completo com cache ${label}`, () => {
    it("webhook -> cache efêmero -> get/search -> send_message com JID descriptografado de jid_enc", async () => {
      const cache = await makeCache();
      const { db, wuz, store } = await setup(cache);
      const user = await connect(store, wuz, `fluxo-${label}@example.com`);
      const chat = "5511911112222@s.whatsapp.net";

      await store.ingestWebhookEvent(user.id, {
        Info: { ID: "w1", Chat: chat, Sender: chat, PushName: "Lia", Timestamp: new Date().toISOString() },
        Message: { conversation: "pauta da reunião de amanhã" },
      });
      const read = await store.listMessages(user.id, chat, 10, false);
      expect(read.map((m) => m.text)).toEqual(["pauta da reunião de amanhã"]);
      const hits = await store.searchMessages(user.id, "reunião", 10);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.chat_id).toBe(chat);

      await store.setChatPermission(user.id, chat, "reply");
      const sent = await store.sendMessage(user.id, chat, "combinado", "w1");
      expect(sent.id).toBeTruthy();
      expect(wuz.sent.at(-1)).toEqual({ phone: chat, body: "combinado" });

      const log = await db.query<{ jid_hash: string }>("SELECT jid_hash FROM send_log WHERE user_id = $1", [user.id]);
      expect(log.rows.map((r) => r.jid_hash)).toEqual([keyedHash(KEY, "jid", chat)]);

      // Nada de mensagem, telefone ou JID em texto claro no Postgres.
      const dump = await dumpDatabase(db);
      expect(dump).not.toContain("pauta da reunião");
      expect(dump).not.toContain("combinado");
      expect(dump).not.toContain("5511911112222");
      expect(dump).not.toContain("5511999999999");
      expect(dump).not.toContain("@s.whatsapp.net");

      expect(await store.clearMessageCache(user.id)).toBe(2);
      expect(await store.listMessages(user.id, chat, 10, false)).toHaveLength(0);
      await store.ingestParsed(user.id, msg("w3", chat, "depois"));
      await disconnectAndWipe(store, user.id);
      expect(await cache.listUser(user.id, 10)).toHaveLength(0);
      await db.close();
    });

    it("limite por conversa no Store", async () => {
      const cache = await makeCache();
      const { db, wuz, store } = await setup(cache, { MESSAGE_CACHE_PER_CHAT_CAP: "5" });
      const user = await connect(store, wuz, `cap-${label}@example.com`);
      const chat = "5511933334444@s.whatsapp.net";
      const t0 = Date.now() - 60_000;
      for (let i = 0; i < 8; i++) {
        await store.ingestParsed(user.id, msg(`c${i}`, chat, `mensagem ${i}`, new Date(t0 + i * 1000)));
      }
      const list = await store.listMessages(user.id, chat, 50, false);
      expect(list.map((m) => m.id)).toEqual(["c3", "c4", "c5", "c6", "c7"]);
      await db.close();
    });
  });
}

await sharedStoreSuite("memória", async () => new MemoryMessageCache());

// ---------------------------------------------------------------------------

describe("Postgres sem telefones em texto claro", () => {
  it("schema novo não tem messages, preview_enc, phone, jid nem chat_jid", async () => {
    const { db } = await setup();
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()",
    );
    expect(tables.rows.map((r) => r.table_name)).not.toContain("messages");
    expect(await columns(db, "chats")).toEqual(
      ["is_group", "jid_enc", "jid_hash", "last_message_at", "name", "permission", "sync_anchor_enc", "user_id"].sort(),
    );
    const accounts = await columns(db, "wa_accounts");
    expect(accounts).toContain("phone_hash");
    expect(accounts).toContain("phone_enc");
    expect(accounts).not.toContain("phone");
    expect(accounts).not.toContain("jid");
    expect(await columns(db, "send_log")).toContain("jid_hash");
    expect(await columns(db, "send_log")).not.toContain("chat_jid");
    await db.close();
  });

  it("conta, conversas, grupos e envios não deixam telefone legível; comportamento da UI preservado", async () => {
    const { db, wuz, store } = await setup();
    const user = await connect(store, wuz, "tel@example.com", "5511988887777");
    await store.ingestParsed(user.id, msg("p1", "5511912345678@s.whatsapp.net", "oi"));
    await store.ingestParsed(user.id, msg("p2", "120363000000000123@g.us", "grupo"));
    await store.setChatPermission(user.id, "5511912345678@s.whatsapp.net", "reply");
    await store.sendMessage(user.id, "5511912345678@s.whatsapp.net", "resposta");

    const dump = await dumpDatabase(db);
    for (const leak of ["5511988887777", "5511912345678", "120363000000000123", "@s.whatsapp.net", "@g.us"]) {
      expect(dump).not.toContain(leak);
    }

    const account = await store.getAccount(user.id);
    expect(store.accountPhone(account)).toBe("5511988887777");
    expect(account?.phone_hash).toBe(keyedHash(KEY, "phone", "5511988887777"));
    expect(account?.phone_enc?.startsWith("v1.")).toBe(true);

    // JIDs continuam disponíveis em memória (tools e máscara 4+4 da UI).
    const chats = await store.listRecentChats(user.id, 10);
    expect(chats.map((c) => c.jid).sort()).toEqual(["120363000000000123@g.us", "5511912345678@s.whatsapp.net"]);
    const row = await db.query<{ jid_enc: string }>("SELECT jid_enc FROM chats WHERE user_id = $1 AND jid_hash = $2", [
      user.id,
      store.jidHash("5511912345678@s.whatsapp.net"),
    ]);
    expect(decryptText(KEY, row.rows[0]!.jid_enc)).toBe("5511912345678@s.whatsapp.net");

    // Token opaco continua resolvendo para o JID.
    const opaque = store.opaqueChatId("5511912345678@s.whatsapp.net");
    expect(await store.resolveOpaqueChatId(user.id, opaque)).toBe("5511912345678@s.whatsapp.net");

    // Mesmo número não pode ser ligado a outro e-mail (via phone_hash).
    const other = await store.ensureUser("outro@example.com");
    await expect(startPhonePairing(store, store.config, other.id, "5511988887777")).rejects.toThrow(/outro e-mail/);
    await db.close();
  });

  it("migração converte banco legado com telefones em texto claro e é idempotente", async () => {
    const db = await createPgliteDb();
    // Esquema antigo (como em produção antes deste PR).
    await db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, clerk_user_id TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'except_blocked', retention_days INTEGER NOT NULL DEFAULT 7,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE wa_accounts (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, phone TEXT,
        wuzapi_user_id TEXT, wuzapi_token_enc TEXT NOT NULL, webhook_secret_hash TEXT NOT NULL, status TEXT NOT NULL,
        jid TEXT, pairing_code TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE UNIQUE INDEX wa_accounts_phone_uq ON wa_accounts (phone) WHERE phone IS NOT NULL;
      CREATE TABLE chats (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, jid TEXT NOT NULL, name TEXT,
        is_group BOOLEAN NOT NULL, permission TEXT NOT NULL DEFAULT 'read', last_message_at TIMESTAMPTZ,
        preview_enc TEXT, message_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, jid));
      CREATE TABLE messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, chat_jid TEXT NOT NULL, wa_id TEXT NOT NULL,
        body_enc TEXT, sent_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
      CREATE TABLE send_log (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT NOT NULL, content_hash TEXT NOT NULL, sent_at TIMESTAMPTZ NOT NULL);
    `);
    await db.query("INSERT INTO users (id, email, retention_days) VALUES ('u1', 'legado@example.com', 30)");
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone, wuzapi_token_enc, webhook_secret_hash, status, jid) VALUES ('u1', '5511977776666', 'tok', 'wh', 'connected', '5511977776666@s.whatsapp.net')",
    );
    await db.query(
      "INSERT INTO chats (user_id, jid, name, is_group, permission, preview_enc, message_count) VALUES ('u1', '5511912345678@s.whatsapp.net', 'Lia', false, 'reply', 'v1.previa', 3), ('u1', '120363000000000999@g.us', NULL, true, 'blocked', NULL, 0)",
    );
    await db.query("INSERT INTO messages (id, user_id, chat_jid, wa_id, body_enc, sent_at, expires_at) VALUES ('m1', 'u1', '5511912345678@s.whatsapp.net', 'x', 'v1.x', NOW(), NOW())");
    await db.query("INSERT INTO send_log (id, user_id, chat_jid, content_hash, sent_at) VALUES ('s1', 'u1', '5511912345678@s.whatsapp.net', 'h', NOW())");

    await expect(migrate(db)).rejects.toThrow(/MESSAGE_ENCRYPTION_KEY/);
    await migrate(db, { encryptionKey: KEY });
    await migrate(db, { encryptionKey: KEY }); // idempotente

    const dump = await dumpDatabase(db);
    for (const leak of ["5511977776666", "5511912345678", "120363000000000999", "@s.whatsapp.net", "v1.previa"]) {
      expect(dump).not.toContain(leak);
    }
    const tables = await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()");
    expect(tables.rows.map((r) => r.table_name)).not.toContain("messages");

    const store = new Store(db, config(), new FakeWuzapi(), createTranscriber(config()));
    expect(store.accountPhone(await store.getAccount("u1"))).toBe("5511977776666");
    const lia = await store.getChat("u1", "5511912345678@s.whatsapp.net");
    expect(lia?.permission).toBe("reply");
    expect(lia?.name).toBe("Lia");
    expect((await store.getChat("u1", "120363000000000999@g.us"))?.permission).toBe("blocked");
    const sendLog = await db.query<{ jid_hash: string }>("SELECT jid_hash FROM send_log");
    expect(sendLog.rows[0]?.jid_hash).toBe(keyedHash(KEY, "jid", "5511912345678@s.whatsapp.net"));
    expect((await store.getUser("u1"))?.retention_hours).toBe(24);
    // PK nova impede duplicar a mesma conversa.
    await store.upsertChat("u1", { jid: "5511912345678@s.whatsapp.net", isGroup: false });
    expect((await db.query("SELECT jid_hash FROM chats WHERE user_id = 'u1'")).rows).toHaveLength(2);
    await db.close();
  });

  it("migração preserva 24h, 72h, 120h e 168h existentes, normaliza inválidos para 24h e não alarga usuários antigos", async () => {
    const db = await createPgliteDb();
    await db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, clerk_user_id TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'except_blocked',
        retention_days INTEGER NOT NULL DEFAULT 7,
        retention_hours INTEGER NOT NULL DEFAULT 24,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    `);
    await db.query("INSERT INTO users (id, email, retention_days, retention_hours) VALUES ('u24', 'u24@example.com', 7, 24), ('u72', 'u72@example.com', 7, 72), ('u120', 'u120@example.com', 7, 120), ('u168', 'u168@example.com', 7, 168), ('ubad', 'ubad@example.com', 7, 48)");
    await migrate(db);
    await migrate(db); // idempotente
    const rows = await db.query<{ id: string; retention_hours: number }>("SELECT id, retention_hours FROM users ORDER BY id");
    expect(Object.fromEntries(rows.rows.map((row) => [row.id, row.retention_hours]))).toEqual({
      u120: 120,
      u168: 168,
      u24: 24,
      u72: 72,
      ubad: 24,
    });
    await db.close();
  });
});

// ---------------------------------------------------------------------------

describe("WuzAPI sem histórico", () => {
  it("provisiona usuário com history=0 e desliga histórico de contas existentes", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ success: true, data: { id: "42" } }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    await client.createUser({ name: "wa-x", token: "t", webhook: "http://app:3000/webhooks/wuzapi", events: "Message" });
    const created = calls.find((c) => c.url.endsWith("/admin/users"));
    expect(created?.body.history).toBe(0);
    await client.disableHistory("t");
    const history = calls.find((c) => c.url.endsWith("/session/history"));
    expect(history?.body).toEqual({ history: 0 });
    await client.connect("t");
    const connectCall = calls.find((c) => c.url.endsWith("/session/connect"));
    // HistorySync é assinado para receber o histórico recente pelo webhook, mas o WuzAPI continua sem gravar em disco (history=0).
    expect(connectCall?.body.Subscribe).toContain("HistorySync");
  });

  it("pareamento cria usuário WuzAPI sem histórico", async () => {
    const { db, wuz, store } = await setup();
    const user = await store.ensureUser("pair@example.com");
    await startPhonePairing(store, store.config, user.id, "5511999999999");
    expect(wuz.historyDisabled.length).toBe(1);
    await db.close();
  });
});

// ---------------------------------------------------------------------------

const hasRedis = (() => {
  try {
    const probe = spawn("redis-server", ["--version"]);
    probe.on("error", () => undefined);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasRedis)("cache Redis somente RAM", () => {
  let proc: ChildProcess | null = null;
  let dir = "";
  let cache: RedisMessageCache;

  beforeAll(async () => {
    const port = await freePort();
    dir = mkdtempSync(join(tmpdir(), "wamcp-redis-"));
    proc = spawn(
      "redis-server",
      ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--maxmemory", "512mb", "--maxmemory-policy", "allkeys-lru", "--dir", dir],
      { stdio: "ignore" },
    );
    for (let i = 0; i < 50; i++) {
      try {
        cache = await RedisMessageCache.connect(`redis://127.0.0.1:${port}`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    (globalThis as Record<string, unknown>).__redisPort = port;
  });

  afterAll(async () => {
    await cache?.close();
    proc?.kill();
  });

  it("responde ping e não grava nada em disco", async () => {
    expect(await cache.ping()).toBe(true);
    await cache.put({ userId: "disk", chatHash: "c", waId: "1", payload: "v1.x", sentAtMs: Date.now(), expiresAtMs: Date.now() + 60_000 }, 10);
    expect(readdirSync(dir).filter((f) => f.endsWith(".rdb") || f.endsWith(".aof"))).toEqual([]);
  });

  it("TTL real: mensagem expira sozinha", async () => {
    const now = Date.now();
    await cache.put({ userId: "ttl", chatHash: "c", waId: "1", payload: "v1.x", sentAtMs: now, expiresAtMs: now + 300 }, 10);
    expect(await cache.get("ttl", "c", "1")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 450));
    expect(await cache.get("ttl", "c", "1")).toBeNull();
    expect(await cache.listChat("ttl", "c", 10)).toHaveLength(0);
    expect(await cache.listUser("ttl", 10)).toHaveLength(0);
  });

  it("dedupe, limite por conversa, retime e clear", async () => {
    const now = Date.now();
    const base = { userId: "cap", chatHash: "c", payload: "v1.x" };
    expect(await cache.put({ ...base, waId: "a", sentAtMs: now, expiresAtMs: now + 60_000 }, 2)).toBe(true);
    expect(await cache.put({ ...base, waId: "a", sentAtMs: now, expiresAtMs: now + 60_000 }, 2)).toBe(false);
    await cache.put({ ...base, waId: "b", sentAtMs: now + 1, expiresAtMs: now + 60_000 }, 2);
    await cache.put({ ...base, waId: "c", sentAtMs: now + 2, expiresAtMs: now + 60_000 }, 2);
    expect((await cache.listChat("cap", "c", 10)).map((e) => e.waId)).toEqual(["c", "b"]);

    await cache.put({ userId: "rt", chatHash: "c1", waId: "old", payload: "v1", sentAtMs: now - 2 * 3600_000, expiresAtMs: now + 3600_000 }, 10);
    await cache.put({ userId: "rt", chatHash: "c2", waId: "new", payload: "v1", sentAtMs: now, expiresAtMs: now + 3600_000 }, 10);
    expect(await cache.retimeUser("rt", 3600_000, now)).toBe(1);
    expect((await cache.listUser("rt", 10)).map((e) => e.waId)).toEqual(["new"]);
    expect(await cache.clearUser("rt")).toBe(1);
    expect(await cache.listUser("rt", 10)).toHaveLength(0);
  });

  it("retimeUser renova o TTL dos índices Redis ao aumentar a retenção", async () => {
    const now = Date.now();
    await cache.put({ userId: "idx", chatHash: "c", waId: "1", payload: "v1.x", sentAtMs: now, expiresAtMs: now + 150 }, 10);
    await cache.retimeUser("idx", 5000, now);
    await new Promise((r) => setTimeout(r, 300));
    expect((await cache.listChat("idx", "c", 10)).map((e) => e.waId)).toEqual(["1"]);
    expect((await cache.listUser("idx", 10)).map((e) => e.waId)).toEqual(["1"]);
  });

  it("trimChat remove as mais antigas acima do cap e limpa os índices", async () => {
    const now = Date.now();
    for (const [i, id] of ["a", "b", "c", "d"].entries()) {
      await cache.put(
        { userId: "trim", chatHash: "c", waId: id, payload: "v1.x", sentAtMs: now + i, expiresAtMs: now + 60_000 },
        10,
      );
    }
    const removed = await cache.trimChat("trim", "c", 2);
    expect(removed.map((e) => e.waId).sort()).toEqual(["a", "b"]);
    expect((await cache.listChat("trim", "c", 10)).map((e) => e.waId)).toEqual(["d", "c"]);
    expect((await cache.listUser("trim")).map((e) => e.waId)).toEqual(["d", "c"]);
  });
});

describe("retime Redis sem teto de mensagens", () => {
  it("retimeUser processa todas as mensagens vivas mesmo com mais de 100.000", async () => {
    const values = new Map<string, string>();
    const userSets = new Map<string, Set<string>>();
    const chatZsets = new Map<string, Map<string, number>>();
    const client = {
      async sMembers(key: string) {
        return [...(userSets.get(key) ?? [])];
      },
      async mGet(keys: string[]) {
        return keys.map((key) => values.get(key) ?? null);
      },
      async set(key: string, value: string) {
        values.set(key, value);
        return "OK";
      },
      async del(keys: string | string[]) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const key of list) values.delete(key);
        return list.length;
      },
      async sRem(key: string, members: string | string[]) {
        const set = userSets.get(key);
        if (!set) return 0;
        const list = Array.isArray(members) ? members : [members];
        let removed = 0;
        for (const member of list) if (set.delete(member)) removed += 1;
        return removed;
      },
      async zRem(key: string, members: string | string[]) {
        const zset = chatZsets.get(key);
        if (!zset) return 0;
        const list = Array.isArray(members) ? members : [members];
        let removed = 0;
        for (const member of list) if (zset.delete(member)) removed += 1;
        return removed;
      },
      async pExpireAt() {
        return true;
      },
    };
    const redisCache = new (RedisMessageCache as unknown as new (client: unknown) => MessageCache)(client);
    const userId = "all";
    const chatHash = "c";
    const now = Date.now();
    const total = 100_001;
    const keys: string[] = [];
    const zset = new Map<string, number>();
    for (let i = 0; i < total; i += 1) {
      const waId = "m" + i;
      const sentAtMs = i === 0 ? now - 2 * 3600_000 : now - i;
      const key = `wamcp:msg:m:${userId}:${chatHash}:${waId}`;
      keys.push(key);
      zset.set(waId, sentAtMs);
      values.set(key, JSON.stringify({ p: "v1.x", s: sentAtMs, e: now + 3600_000 }));
    }
    userSets.set(`wamcp:msg:u:${userId}`, new Set(keys));
    chatZsets.set(`wamcp:msg:z:${userId}:${chatHash}`, zset);

    expect(await redisCache.retimeUser(userId, 3600_000, now)).toBe(1);
    expect(values.has(`wamcp:msg:m:${userId}:${chatHash}:m0`)).toBe(false);
    expect(values.size).toBe(total - 1);
    expect(await redisCache.listUser(userId)).toHaveLength(total - 1);
  });
});

describe.skipIf(!hasRedis)("fluxo completo com Redis", () => {
  // Reaproveita a suíte compartilhada apontando para o Redis iniciado acima não é trivial entre describes;
  // aqui validamos ponta a ponta com uma instância própria.
  let proc: ChildProcess | null = null;
  let cache: RedisMessageCache;
  beforeAll(async () => {
    const port = await freePort();
    proc = spawn("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    for (let i = 0; i < 50; i++) {
      try {
        cache = await RedisMessageCache.connect(`redis://127.0.0.1:${port}`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });
  afterAll(async () => {
    await cache?.close();
    proc?.kill();
  });

  it("webhook -> Redis -> tools -> send_message, sem nada no Postgres", async () => {
    const { db, wuz, store } = await setup(cache);
    expect(store.messages.kind).toBe("redis");
    const user = await connect(store, wuz, "redis-fluxo@example.com");
    const chat = "5511955556666@s.whatsapp.net";
    await store.ingestWebhookEvent(user.id, {
      Info: { ID: "r1", Chat: chat, Sender: chat, PushName: "Bia", Timestamp: new Date().toISOString() },
      Message: { conversation: "mensagem só na RAM" },
    });
    expect((await store.listMessages(user.id, chat, 10, false)).map((m) => m.text)).toEqual(["mensagem só na RAM"]);
    expect(await store.searchMessages(user.id, "RAM", 10)).toHaveLength(1);
    expect(await store.cachedCount(user.id, chat)).toBe(1);
    await store.setChatPermission(user.id, chat, "reply");
    await store.sendMessage(user.id, chat, "ok");
    expect(wuz.sent.at(-1)?.phone).toBe(chat);
    const dump = await dumpDatabase(db);
    expect(dump).not.toContain("mensagem só na RAM");
    expect(dump).not.toContain("5511955556666");
    await disconnectAndWipe(store, user.id);
    expect(await cache.listUser(user.id, 10)).toHaveLength(0);
    await db.close();
  });
});
