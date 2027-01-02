import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import type { AppConfig, ChatPermission } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await check()) return true;
    await sleep(50);
  }
  return false;
}

interface ChatApiItem {
  id: string;
  label: string;
  maskedPhone: string;
  showPhoneSubline: boolean;
  isGroup: boolean;
  permission: ChatPermission;
}

interface ChatApiCounts {
  all: number;
  reply: number;
  read: number;
  blocked: number;
}

interface ChatApiResponse {
  tab: string;
  filter: string;
  query: string;
  mode: string;
  total: number;
  hasMore: boolean;
  nextOffset: number;
  counts: ChatApiCounts;
  items: ChatApiItem[];
}

const PAGE_SIZE = 40;
const TOTAL_PER_TAB = 160;
const BASE_TIME = Date.UTC(2026, 11, 20, 12, 0, 0);

function individualJid(index: number): string {
  return `55119${String(index).padStart(7, "0")}@s.whatsapp.net`;
}

function groupJid(index: number): string {
  return `120363${String(index).padStart(9, "0")}@g.us`;
}

function permissionFor(index: number): ChatPermission {
  if (index % 3 === 1) return "reply";
  if (index % 3 === 2) return "read";
  return "blocked";
}

describe("Performance e paginação da página de conversas", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
    wuz = new FakeWuzapi();
    const cfg = testConfig();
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
    const cfg = testConfig();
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

  async function login(email: string): Promise<string> {
    return testAuthCookie(email);
  }

  async function seedManyChats(userId: string): Promise<void> {
    for (let index = 1; index <= TOTAL_PER_TAB; index += 1) {
      const jid = individualJid(index);
      await store.upsertChat(userId, {
        jid,
        name: `Contato ${index}`,
        isGroup: false,
        at: new Date(BASE_TIME - index * 60_000),
      });
      await store.setChatPermission(userId, jid, permissionFor(index));
    }
    for (let index = 1; index <= TOTAL_PER_TAB; index += 1) {
      const jid = groupJid(index);
      await store.upsertChat(userId, {
        jid,
        name: `Grupo ${index}`,
        isGroup: true,
        at: new Date(BASE_TIME - index * 60_000),
      });
      await store.setChatPermission(userId, jid, permissionFor(index));
    }
  }

  async function fetchChats(
    cookie: string,
    query: Record<string, string | number> = {},
  ): Promise<{ response: Response; text: string; body: ChatApiResponse }> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) params.set(key, String(value));
    const response = await fetch(`${base}/api/chats?${params.toString()}`, {
      headers: { cookie, Accept: "application/json" },
    });
    const text = await response.text();
    const body = JSON.parse(text) as ChatApiResponse;
    return { response, text, body };
  }

  it("GET / não bloqueia quando o WuzAPI está lento e salva o telefone em background", async () => {
    const user = await seedAccount("status-lento@example.com");
    wuz.connected = true;
    wuz.loggedIn = true;
    wuz.jid = "5511900000001:17@s.whatsapp.net";
    const originalStatus = wuz.status.bind(wuz);
    let statusCalls = 0;
    wuz.status = async () => {
      statusCalls += 1;
      await sleep(1500);
      return originalStatus();
    };

    const cookie = await login("status-lento@example.com");
    const startedAt = performance.now();
    const response = await fetch(`${base}/`, { headers: { cookie } });
    const html = await response.text();
    const elapsed = performance.now() - startedAt;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(700);
    expect(statusCalls).toBe(1);
    expect(html).toContain("WhatsApp conectado");
    expect(html).not.toContain("5511900000001");

    // A promessa lenta segue em background e grava o telefone quando resolve.
    const saved = await waitFor(async () => store.accountPhone(await store.getAccount(user.id)) === "5511900000001");
    expect(saved).toBe(true);
    expect(store.accountPhone(await store.getAccount(user.id))).toBe("5511900000001");
  });

  it("GET / responde rápido mesmo com status() e qr() lentos durante o pareamento", async () => {
    await seedAccount("pareamento-lento@example.com", { status: "pairing" });
    wuz.connected = false;
    wuz.loggedIn = false;
    wuz.status = async () => {
      await sleep(2000);
      return { connected: false, loggedIn: false, jid: null };
    };
    wuz.qr = async () => {
      await sleep(2000);
      return "data:image/png;base64,lento";
    };

    const cookie = await login("pareamento-lento@example.com");
    const startedAt = performance.now();
    const response = await fetch(`${base}/`, { headers: { cookie } });
    const html = await response.text();
    const elapsed = performance.now() - startedAt;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(1300);
    expect(html).toContain("Conectar seu WhatsApp");
  });

  it("renderiza só a primeira página de 160 conversas e 160 grupos com rodapé de carregamento", async () => {
    const user = await seedAccount("paginacao@example.com", { phone: "5511988887777" });
    await seedManyChats(user.id);
    const cookie = await login("paginacao@example.com");

    const conversations = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();
    expect((conversations.match(/class="chat-item"/g) ?? []).length).toBe(PAGE_SIZE);
    expect(conversations).toContain("Todos (160)");
    expect(conversations).toContain('data-panel-total="160"');
    expect(conversations).toContain('data-panel-has-more="true"');
    expect(conversations).toContain('data-panel-next-offset="40"');
    expect(conversations).toContain('id="chat-list-footer"');
    expect(conversations).toContain("Mostrando 40 de 160 contatos");
    expect(conversations).toContain('id="chat-load-more"');
    expect(conversations).not.toMatch(/id="chat-load-more"[^>]* hidden/);
    expect(conversations).not.toContain("@s.whatsapp.net");
    expect(conversations).not.toContain("5511900000001");

    const groups = await (await fetch(`${base}/?tab=grupos`, { headers: { cookie } })).text();
    expect((groups.match(/class="chat-item"/g) ?? []).length).toBe(PAGE_SIZE);
    expect(groups).toContain("Todos (160)");
    expect(groups).toContain('data-panel-total="160"');
    expect(groups).toContain('data-panel-has-more="true"');
    expect(groups).toContain('data-panel-next-offset="40"');
    expect(groups).toContain("Mostrando 40 de 160 grupos");
    expect(groups).not.toContain("@g.us");
  });

  it("pagina /api/chats sem duplicar IDs, mantendo ordem por recência e privacidade", async () => {
    const user = await seedAccount("paginas-api@example.com", { phone: "5511988887777" });
    await seedManyChats(user.id);
    const cookie = await login("paginas-api@example.com");

    const ids = new Set<string>();
    const labels: string[] = [];
    const rawPhones: string[] = [];
    for (let index = 1; index <= TOTAL_PER_TAB; index += 1) {
      rawPhones.push(individualJid(index).replace("@s.whatsapp.net", ""));
    }

    for (let page = 0; page < 4; page += 1) {
      const offset = page * PAGE_SIZE;
      const { response, text, body } = await fetchChats(cookie, {
        tab: "conversas",
        limit: PAGE_SIZE,
        offset,
      });

      expect(response.status).toBe(200);
      expect(body.total).toBe(TOTAL_PER_TAB);
      expect(body.counts.all).toBe(TOTAL_PER_TAB);
      expect(body.items).toHaveLength(PAGE_SIZE);
      expect(body.hasMore).toBe(page < 3);
      expect(body.nextOffset).toBe(offset + PAGE_SIZE);

      for (const item of body.items) {
        expect(ids.has(item.id)).toBe(false);
        ids.add(item.id);
        labels.push(item.label);
        expect(item.isGroup).toBe(false);
      }

      // O JSON da API nunca expõe JIDs nem telefones crus.
      expect(text).not.toContain("@s.whatsapp.net");
      expect(text).not.toContain("@g.us");
      for (const phone of rawPhones) expect(text).not.toContain(phone);
    }

    expect(ids.size).toBe(TOTAL_PER_TAB);
    expect(labels).toEqual(Array.from({ length: TOTAL_PER_TAB }, (_, index) => `Contato ${index + 1}`));

    const groups = await fetchChats(cookie, { tab: "grupos", limit: PAGE_SIZE, offset: 0 });
    expect(groups.body.total).toBe(TOTAL_PER_TAB);
    expect(groups.body.items).toHaveLength(PAGE_SIZE);
    expect(groups.body.items.every((item) => item.isGroup)).toBe(true);
    expect(groups.body.hasMore).toBe(true);
    expect(groups.text).not.toContain("@g.us");
    for (let index = 1; index <= TOTAL_PER_TAB; index += 1) {
      expect(groups.text).not.toContain(groupJid(index).replace("@g.us", ""));
    }
  });

  it("filtra e busca no servidor mantendo os totais da aba e alcançando itens fora da primeira página", async () => {
    const user = await seedAccount("filtros@example.com", { phone: "5511988887777" });
    await seedManyChats(user.id);
    const cookie = await login("filtros@example.com");

    const expected: ChatApiCounts = { all: 160, reply: 54, read: 53, blocked: 53 };
    for (const filter of ["reply", "read", "blocked"] as const) {
      const { body } = await fetchChats(cookie, {
        tab: "conversas",
        filter,
        limit: 100,
        offset: 0,
      });
      expect(body.filter).toBe(filter);
      expect(body.counts).toEqual(expected);
      expect(body.total).toBe(expected[filter]);
      expect(body.items).toHaveLength(expected[filter]);
      expect(body.items.every((item) => item.permission === filter)).toBe(true);
      expect(body.hasMore).toBe(false);
      expect(body.nextOffset).toBe(expected[filter]);
    }

    // Filtro paginado: a primeira página continua restrita à permissão.
    const replyPage = await fetchChats(cookie, { tab: "conversas", filter: "reply", limit: 20, offset: 0 });
    expect(replyPage.body.items).toHaveLength(20);
    expect(replyPage.body.items.every((item) => item.permission === "reply")).toBe(true);
    expect(replyPage.body.hasMore).toBe(true);
    expect(replyPage.body.nextOffset).toBe(20);

    // Busca por nome, incluindo itens que não estariam na primeira página.
    const byName = await fetchChats(cookie, { tab: "conversas", q: "Contato 12", limit: 100 });
    const expectedNames = Array.from({ length: TOTAL_PER_TAB }, (_, index) => `Contato ${index + 1}`)
      .filter((label) => label.toLowerCase().includes("contato 12"));
    expect(byName.body.counts.all).toBe(TOTAL_PER_TAB);
    expect(byName.body.total).toBe(expectedNames.length);
    expect(byName.body.items.map((item) => item.label)).toEqual(expectedNames);
    expect(byName.body.items.some((item) => item.label === "Contato 120")).toBe(true);
    expect(byName.body.items.some((item) => item.label === "Contato 129")).toBe(true);

    // Busca pelos 4 últimos dígitos do telefone mascarado encontra o item #145,
    // que está muito além da primeira página (offset 0..39).
    const firstPage = await fetchChats(cookie, { tab: "conversas", limit: PAGE_SIZE, offset: 0 });
    const byMasked = await fetchChats(cookie, { tab: "conversas", q: "0145", limit: PAGE_SIZE });
    expect(byMasked.body.total).toBe(1);
    expect(byMasked.body.items).toHaveLength(1);
    expect(byMasked.body.items[0]?.label).toBe("Contato 145");
    expect(byMasked.body.items[0]?.maskedPhone).toBe("5511••••0145");
    expect(firstPage.body.items.some((item) => item.id === byMasked.body.items[0]?.id)).toBe(false);
    expect(byMasked.text).not.toContain("5511900000145");
    expect(byMasked.text).not.toContain("@s.whatsapp.net");

    // Busca paginada na aba de grupos.
    const groupPages = [];
    for (const offset of [0, 5, 10]) {
      groupPages.push(await fetchChats(cookie, { tab: "grupos", q: "Grupo 14", limit: 5, offset }));
    }
    expect(groupPages[0]?.body.total).toBe(11);
    expect(groupPages[0]?.body.hasMore).toBe(true);
    expect(groupPages[1]?.body.hasMore).toBe(true);
    expect(groupPages[2]?.body.hasMore).toBe(false);
    const groupLabels = groupPages.flatMap((page) => page.body.items.map((item) => item.label));
    expect(groupLabels).toEqual(["Grupo 14", ...Array.from({ length: 10 }, (_, index) => `Grupo ${140 + index}`)]);
    expect(new Set(groupLabels).size).toBe(groupLabels.length);
    expect(groupLabels.every((label) => label.includes("Grupo 14"))).toBe(true);
    expect(groupPages.every((page) => page.body.counts.all === TOTAL_PER_TAB)).toBe(true);
  });

  it("marca o skeleton de carregamento nas abas e protege POST /api/chats/sync com auth e cooldown", async () => {
    const user = await seedAccount("skeleton-sync@example.com", { phone: "5511988887777" });
    await store.upsertChat(user.id, { jid: individualJid(1), name: "Contato 1", isGroup: false });
    await store.upsertChat(user.id, { jid: individualJid(2), name: "Contato 2", isGroup: false });
    await store.upsertChat(user.id, { jid: individualJid(3), name: "Contato 3", isGroup: false });
    await store.upsertChat(user.id, { jid: groupJid(1), name: "Grupo 1", isGroup: true });
    await store.upsertChat(user.id, { jid: groupJid(2), name: "Grupo 2", isGroup: true });
    const cookie = await login("skeleton-sync@example.com");

    for (const tab of ["conversas", "grupos"]) {
      const html = await (await fetch(`${base}/?tab=${tab}`, { headers: { cookie } })).text();
      expect(html).toContain('id="chat-skeleton"');
      expect(html).toContain("chat-skeleton-item");
      expect(html).toContain("skeleton-avatar");
      expect(html).toContain("skeleton-line");
      expect(html).toContain("skeleton-icon");
      expect(html).toContain('id="chat-sync-indicator"');
    }

    const origin = new URL(base).origin;
    const unauthorized = await fetch(`${base}/api/chats/sync`, { method: "POST", headers: { origin } });
    expect(unauthorized.status).toBe(401);

    const first = await fetch(`${base}/api/chats/sync`, { method: "POST", headers: { cookie, origin } });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      ok: boolean;
      synced: boolean;
      cached?: boolean;
      counts: { conversas: number; grupos: number };
    };
    expect(firstBody.ok).toBe(true);
    expect(firstBody.cached).toBeUndefined();
    expect(firstBody.counts).toEqual({ conversas: 3, grupos: 2 });

    const second = await fetch(`${base}/api/chats/sync`, { method: "POST", headers: { cookie, origin } });
    expect(second.status).toBe(200);
    expect(second.headers.get("cache-control")).toBe("no-store");
    const secondBody = (await second.json()) as {
      ok: boolean;
      cached?: boolean;
      counts: { conversas: number; grupos: number };
    };
    expect(secondBody.ok).toBe(true);
    expect(secondBody.cached).toBe(true);
    expect(secondBody.counts).toEqual({ conversas: 3, grupos: 2 });

    // ?force=1 ignora o cooldown e inicia uma sincronização nova.
    const forced = await fetch(`${base}/api/chats/sync?force=1`, { method: "POST", headers: { cookie, origin } });
    expect(forced.status).toBe(200);
    const forcedBody = (await forced.json()) as {
      ok: boolean;
      cached?: boolean;
      counts: { conversas: number; grupos: number };
    };
    expect(forcedBody.ok).toBe(true);
    expect(forcedBody.cached).toBeUndefined();
    expect(forcedBody.counts).toEqual({ conversas: 3, grupos: 2 });
  });

  it("não usa localStorage nem sessionStorage no JavaScript do painel", () => {
    const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    // localStorage só nos avisos fecháveis do painel; sessionStorage só para o aceite do pareamento e o rascunho de tags.
    const dismissibleAt = appJs.indexOf("Avisos fecháveis do painel");
    expect(dismissibleAt).toBeGreaterThan(-1);
    expect(appJs.slice(0, dismissibleAt)).not.toContain("localStorage");
    const storageUses = appJs.match(/(?:window\.)?sessionStorage\.\w+\([^)]*\)/g) ?? [];
    for (const use of storageUses) {
      expect(use).toMatch(/sessionStorage\.(?:getItem|setItem|removeItem)\((?:PAIR_ACCEPT_KEY|"zapiro\.bulkTagsDraft")[,)]/);
    }
    expect(appJs.match(/sessionStorage/g)?.length ?? 0).toBe(storageUses.length);
  });
});
