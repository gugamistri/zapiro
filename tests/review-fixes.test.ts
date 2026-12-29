import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseMessageEvent } from "../src/events.js";
import { isLidJid, normalizeChatJid } from "../src/phone.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Correções da revisão de código", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let store: Store;
  let cfg: AppConfig;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
    cfg = testConfig();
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

  async function seedAccount(
    email: string,
    input: { phone?: string | null; status?: string } = {},
  ) {
    const user = await store.ensureUser(email);
    const phone = input.phone ?? null;
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [
        user.id,
        phone ? store.phoneHash(phone) : null,
        phone ? encryptText(cfg.messageEncryptionKey, phone) : null,
        "w1",
        encryptText(cfg.messageEncryptionKey, "tok-1"),
        sha256Hex("sec-1"),
        input.status ?? "connected",
      ],
    );
    return user;
  }

  it("não carimba contatos sincronizados com lista vazia e sempre funde o self-chat @lid", async () => {
    const user = await seedAccount("sync-vazio@example.com", { phone: "5511900000001" });
    const ownerPhoneJid = "5511900000001@s.whatsapp.net";
    const ownerLid = "40000000000001@lid";
    await store.upsertChat(user.id, { jid: ownerPhoneJid, name: null, isGroup: false });
    await store.upsertChat(user.id, { jid: ownerLid, name: null, isGroup: false, at: new Date("2026-12-21T12:00:00Z") });
    wuz.lidByPhone.set("5511900000001", ownerLid);
    wuz.contactsList = [];

    // Lista vazia: não marca como sincronizado, mas funde o self-chat @lid.
    await store.syncContactNames(user.id);
    expect(wuz.listContactsCalls).toBe(1);
    expect(wuz.getLidCalls).toContain("5511900000001");
    expect(await store.getChat(user.id, ownerLid)).toBeNull();
    expect((await store.getChat(user.id, ownerPhoneJid))?.name).toBe("Você");

    // Sem carimbo, a próxima chamada tenta de novo mesmo dentro do cooldown.
    await store.syncContactNames(user.id);
    expect(wuz.listContactsCalls).toBe(2);

    // Lista não vazia: aplica, importa e só então carimba (cooldown volta a valer).
    const importedJid = "5511900002222@s.whatsapp.net";
    wuz.contactsList = [{ jid: importedJid, name: "Contato Importado" }];
    await store.syncContactNames(user.id);
    expect(wuz.listContactsCalls).toBe(3);
    expect((await store.getChat(user.id, importedJid))?.name).toBe("Contato Importado");

    await store.syncContactNames(user.id);
    expect(wuz.listContactsCalls).toBe(3);
  });

  it("GET /api/pairing/status responde sem importar a agenda quando já está logado", async () => {
    await seedAccount("status-rapido@example.com", { phone: "5511900000001", status: "pairing" });
    wuz.connected = true;
    wuz.loggedIn = true;
    wuz.jid = "5511900000001@s.whatsapp.net";
    wuz.contactsList = [{ jid: "5511900002222@s.whatsapp.net", name: "Contato" }];
    const originalConversations = wuz.conversations.bind(wuz);
    wuz.conversations = async () => {
      await sleep(2000);
      return originalConversations();
    };

    const cookie = testAuthCookie("status-rapido@example.com");
    const startedAt = Date.now();
    const res = await fetch(`${base}/api/pairing/status`, { headers: { cookie } });
    const body = (await res.json()) as { status: string; connected: boolean; loggedIn: boolean };
    const elapsed = Date.now() - startedAt;

    expect(res.status).toBe(200);
    expect(body).toEqual({ status: "connected", connected: true, loggedIn: true });
    // Sem syncConversations: não bloqueia na agenda (nem em /chat/conversations).
    expect(elapsed).toBeLessThan(1000);
    expect(wuz.listContactsCalls).toBe(0);
    expect(wuz.listGroupsCalls).toBe(0);
    expect(wuz.historyDisabled).toContain("tok-1");
  });

  it("mantém o sync marcado como running no trabalho real mesmo após o timeout de 4s", async () => {
    const user = await seedAccount("sync-real@example.com", { phone: "5511900000001" });
    await store.upsertChat(user.id, {
      jid: "5511900002222@s.whatsapp.net",
      name: "Contato",
      isGroup: false,
    });
    wuz.connected = true;
    wuz.loggedIn = true;
    wuz.jid = "5511900000001@s.whatsapp.net";
    let conversationCalls = 0;
    wuz.conversations = async () => {
      conversationCalls += 1;
      await sleep(4500);
      return [];
    };

    const cookie = testAuthCookie("sync-real@example.com");
    const firstStarted = Date.now();
    const origin = new URL(base).origin;
    const first = await fetch(`${base}/api/chats/sync`, { method: "POST", headers: { cookie, origin } });
    const firstBody = (await first.json()) as { ok: boolean; synced: boolean; cached?: boolean };
    expect(first.status).toBe(200);
    expect(Date.now() - firstStarted).toBeGreaterThanOrEqual(3900);
    expect(firstBody.synced).toBe(false);

    // O primeiro HTTP já respondeu, mas o trabalho real ainda está rodando.
    // Um force novo deve esperar o mesmo trabalho, nunca iniciar outro em paralelo.
    const second = await fetch(`${base}/api/chats/sync?force=1`, { method: "POST", headers: { cookie, origin } });
    const secondBody = (await second.json()) as { ok: boolean; cached?: boolean; synced: boolean };
    expect(second.status).toBe(200);
    expect(secondBody.cached).toBe(true);
    expect(secondBody.synced).toBe(true);
    expect(conversationCalls).toBe(1);
  });

  it("nunca importa nomes que são só telefone e preserva nomes já conhecidos", async () => {
    const user = await seedAccount("privacy-import@example.com", { phone: "5511900000001" });
    const existingJid = "5511900004444@s.whatsapp.net";
    await store.upsertChat(user.id, { jid: existingJid, name: "Maria Silva", isGroup: false });
    wuz.contactsList = [
      { jid: "5511900001111@s.whatsapp.net", name: "+55 11 99999-9999" },
      { jid: "5511900002222@s.whatsapp.net", name: "Contato OK" },
      { jid: "5511900003333@s.whatsapp.net", name: "(11) 98888-7777" },
      { jid: existingJid, name: "55119 0000-4444" },
      { jid: "5511900000001@s.whatsapp.net", name: "Gabriel Monteiro" },
    ];

    await store.syncContactNames(user.id);

    expect(await store.getChat(user.id, "5511900001111@s.whatsapp.net")).toBeNull();
    expect(await store.getChat(user.id, "5511900003333@s.whatsapp.net")).toBeNull();
    expect((await store.getChat(user.id, "5511900002222@s.whatsapp.net"))?.name).toBe("Contato OK");
    // Contato cujo nome na agenda é o telefone não apaga o nome real já salvo.
    expect((await store.getChat(user.id, existingJid))?.name).toBe("Maria Silva");

    const rows = await db.query<{ name: string | null }>(
      "SELECT name FROM chats WHERE user_id = $1 AND name IS NOT NULL",
      [user.id],
    );
    for (const row of rows.rows) {
      expect(row.name ?? "").not.toMatch(/^[+\d][\d\s().-]*$/);
    }
  });

  it("resolve tokens opacos de conversas além das 5000 mais recentes", async () => {
    const user = await seedAccount("opacos@example.com");
    const targetJid = "5511900009999@s.whatsapp.net";
    const total = 5005;
    const now = Date.UTC(2026, 0, 1);
    const rows: Array<[string, string, string, string | null]> = [
      [targetJid, "Contato Alvo", "read", null],
    ];
    for (let index = 0; index < total - 1; index += 1) {
      const jid = `55119${String(index).padStart(7, "0")}@s.whatsapp.net`;
      rows.push([
        jid,
        `Contato ${index}`,
        "read",
        new Date(now + index * 1000).toISOString(),
      ]);
    }

    const CHUNK = 1000;
    for (let start = 0; start < rows.length; start += CHUNK) {
      const chunk = rows.slice(start, start + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map(([jid, name, permission, lastMessageAt], index) => {
        const p = index * 7;
        values.push(
          user.id,
          store.jidHash(jid),
          encryptText(cfg.messageEncryptionKey, jid),
          name,
          false,
          permission,
          lastMessageAt,
        );
        return `($${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5}, $${p + 6}, $${p + 7})`;
      });
      await db.query(
        `INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at)
         VALUES ${tuples.join(", ")}`,
        values,
      );
    }

    expect(await store.resolveOpaqueChatId(user.id, store.opaqueChatId(targetJid))).toBe(targetJid);
    expect(await store.resolveOpaqueChatIds(user.id, [store.opaqueChatId(targetJid)])).toEqual([targetJid]);
  });

  it("funde o self-chat @lid numa transação, migra send_log/cache e mantém o sufixo (você)", async () => {
    const user = await seedAccount("merge@example.com", { phone: "5511900000001" });
    const ownerPhoneJid = "5511900000001@s.whatsapp.net";
    const ownerLid = "40000000000001@lid";
    const lidHash = store.jidHash(ownerLid);
    const phoneHash = store.jidHash(ownerPhoneJid);

    await store.upsertChat(user.id, {
      jid: ownerPhoneJid,
      name: "Gabriel Monteiro (você)",
      isGroup: false,
      at: new Date("2026-12-20T09:00:00Z"),
    });
    await store.upsertChat(user.id, {
      jid: ownerLid,
      name: null,
      isGroup: false,
      at: new Date("2026-12-21T12:00:00Z"),
    });
    await store.setChatPermission(user.id, ownerLid, "reply");
    await db.query(
      "INSERT INTO send_log (id, user_id, jid_hash, content_hash, sent_at) VALUES ($1,$2,$3,$4,$5)",
      ["s1", user.id, lidHash, "hash-1", new Date().toISOString()],
    );
    const expiresAtMs = Date.now() + 60_000;
    await store.messages.put(
      {
        userId: user.id,
        chatHash: lidHash,
        waId: "w1",
        payload: encryptText(cfg.messageEncryptionKey, "self message"),
        sentAtMs: Date.now(),
        expiresAtMs,
      },
      cfg.messageCachePerChatCap,
    );
    wuz.lidByPhone.set("5511900000001", ownerLid);
    wuz.contactsList = [];

    await store.syncContactNames(user.id);

    expect(await store.getChat(user.id, ownerLid)).toBeNull();
    const ownerChat = await store.getChat(user.id, ownerPhoneJid);
    expect(ownerChat?.name).toBe("Gabriel Monteiro (você)");
    expect(ownerChat?.permission).toBe("reply");
    const sendLog = await db.query<{ jid_hash: string }>(
      "SELECT jid_hash FROM send_log WHERE id = 's1'",
    );
    expect(sendLog.rows[0]?.jid_hash).toBe(phoneHash);
    expect(await store.cachedCount(user.id, ownerPhoneJid)).toBe(1);

    // Um sync posterior com o dono na agenda não troca por "Você" nem remove "(você)".
    wuz.contactsList = [{ jid: ownerPhoneJid, name: "Gabriel Monteiro" }];
    await store.syncContactNames(user.id, undefined, true);
    expect((await store.getChat(user.id, ownerPhoneJid))?.name).toBe("Gabriel Monteiro (você)");
  });

  it("resolve @lid só por candidatos do contato, nunca pelo telefone do dono", () => {
    const ownerPhone = "5511900000001@s.whatsapp.net";
    const peerPhone = "5511988881111@s.whatsapp.net";
    const lid = "70000000000001@lid";

    const incoming = parseMessageEvent({
      Info: {
        ID: "i1",
        Chat: lid,
        Sender: lid,
        SenderAlt: peerPhone,
        RecipientAlt: ownerPhone,
        IsGroup: false,
        IsFromMe: false,
      },
      Message: { conversation: "oi" },
    });
    expect(incoming?.chatJid).toBe(peerPhone);

    const incomingWithOwnerOnly = parseMessageEvent({
      Info: {
        ID: "i2",
        Chat: lid,
        Sender: lid,
        RecipientAlt: ownerPhone,
        RecipientPN: ownerPhone,
        IsGroup: false,
        IsFromMe: false,
      },
      Message: { conversation: "oi" },
    });
    expect(incomingWithOwnerOnly?.chatJid).toBe("70000000000001@lid");

    const outgoing = parseMessageEvent({
      Info: {
        ID: "o1",
        Chat: lid,
        Sender: ownerPhone,
        SenderAlt: ownerPhone,
        RecipientAlt: peerPhone,
        IsGroup: false,
        IsFromMe: true,
      },
      Message: { conversation: "oi" },
    });
    expect(outgoing?.chatJid).toBe(peerPhone);

    const outgoingWithOwnerOnly = parseMessageEvent({
      Info: {
        ID: "o2",
        Chat: lid,
        Sender: ownerPhone,
        SenderAlt: ownerPhone,
        SenderPN: ownerPhone,
        IsGroup: false,
        IsFromMe: true,
      },
      Message: { conversation: "oi" },
    });
    expect(outgoingWithOwnerOnly?.chatJid).toBe("70000000000001@lid");

    const outgoingChatAlt = parseMessageEvent({
      Info: {
        ID: "o3",
        Chat: lid,
        Sender: ownerPhone,
        ChatAlt: peerPhone,
        SenderAlt: ownerPhone,
        IsGroup: false,
        IsFromMe: true,
      },
      Message: { conversation: "oi" },
    });
    expect(outgoingChatAlt?.chatJid).toBe(peerPhone);
  });

  it("normaliza o servidor do JID sem diferenciar maiúsculas e usa isLidJid", () => {
    expect(normalizeChatJid("12345:2@LID")).toBe("12345@lid");
    expect(normalizeChatJid("12345@s.WHATSAPP.NET")).toBe("12345@s.whatsapp.net");
    expect(isLidJid("12345@LID")).toBe(true);
    expect(isLidJid("abc@lid")).toBe(true);
    expect(isLidJid("5511999999999@s.whatsapp.net")).toBe(false);
    expect(isLidJid(null)).toBe(false);
  });

  it("configura o WuzAPI com ENTRYPOINT separado e nome de dispositivo Zapiro", () => {
    const compose = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
    expect(compose).toContain('entrypoint: ["/app/wuzapi"]');
    expect(compose).toContain('command: ["--logtype=console", "--color=true", "--skipmedia", "--osname=Zapiro"]');
    expect(compose).toContain("SESSION_DEVICE_NAME: Zapiro");
    expect(compose).not.toMatch(/command:\s*\["\/app\/wuzapi"/);
  });

  it("app.js usa prazo real no contador, não abre o formulário sozinho e força o sync pós-conexão", () => {
    const appJs = readFileSync(join(ROOT, "public", "app.js"), "utf8");

    const timerBlock = appJs.slice(appJs.indexOf("if (pairCodeTimer)"), appJs.indexOf("if (pairShowForm)"));
    expect(timerBlock).toContain("const deadline = Date.now()");
    expect(timerBlock).toContain("Math.ceil((deadline - Date.now()) / 1000)");
    expect(timerBlock).toContain("visibilitychange");
    expect(timerBlock).toContain("Código expirado");
    // Expirar o contador não pode abrir o formulário; só o clique em "Gerar outro código".
    expect(timerBlock).not.toContain("revealPhoneForm");
    expect(appJs.slice(appJs.indexOf("if (pairShowForm)")).includes("revealPhoneForm")).toBe(true);

    const syncBlock = appJs.slice(
      appJs.indexOf("async function runBackgroundSync"),
      appJs.indexOf("async function forceRefresh"),
    );
    expect(syncBlock).toContain('"/api/chats/sync?force=1"');
    expect(syncBlock).toContain("runBackgroundSync({ force: true })");
    expect(syncBlock).toContain("followUpSyncDone");
  });
});
