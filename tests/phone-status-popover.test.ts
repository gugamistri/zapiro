import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store, type McpCallLogEntry } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { formatRelativeTime } from "../src/web.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

interface Ctx { db: Db; store: Store; server: Server; base: string }
let ctx: Ctx;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const config = loadConfig({ NODE_ENV: "test", PUBLIC_BASE_URL: "http://127.0.0.1", MESSAGE_ENCRYPTION_KEY: "a".repeat(64), TRANSCRIBE_PROVIDER: "none" });
  const store = new Store(db, config, wuz, createTranscriber(config), new MemoryMessageCache());
  const app = createApp({ config, store, auth: createTestAuth() });
  const port = await freePort();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, server, base: "http://127.0.0.1:" + port };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

let phoneSeq = 0;
async function seedConnected(email: string, retention?: 1 | 6 | 24 | 72 | 120 | 168) {
  phoneSeq += 1;
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "55119999955" + String(phoneSeq).padStart(2, "0"));
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("s-" + user.id)]);
  if (retention) await ctx.store.setRetention(user.id, retention);
  return user;
}

async function log(userId: string, toolName: string, outcome: string, agoMs: number, clientName: string | null = "Grok Bot") {
  const entry: McpCallLogEntry = {
    userId, clientId: "cli", clientName, toolName, outcome, errorCode: null, latencyMs: 12,
    resultCount: 1, isGroup: false, retentionHours: 24, syncStatus: null,
  };
  await ctx.store.logMcpCall(entry);
  await ctx.db.query(
    "UPDATE mcp_call_log SET created_at = $2 WHERE id = (SELECT MAX(id) FROM mcp_call_log WHERE user_id = $1)",
    [userId, new Date(Date.now() - agoMs).toISOString()],
  );
}

async function panel(email: string, tab?: string): Promise<string> {
  const res = await fetch(ctx.base + "/" + (tab ? "?tab=" + tab : ""), { headers: { cookie: await testAuthCookie(email) } });
  expect(res.status).toBe(200);
  return res.text();
}

describe("Store.getMcpUsageSummary", () => {
  it("devolve zeros e null quando não há chamadas", async () => {
    const user = await seedConnected("zero@example.com");
    expect(await ctx.store.getMcpUsageSummary(user.id)).toEqual({
      queries7d: 0, sentMessages7d: 0, totalCalls7d: 0, lastCallAt: null, lastClientName: null,
    });
  });

  it("conta consultas, envios ok e total com chamadas mistas, e traz o último assistente", async () => {
    const user = await seedConnected("mixed@example.com");
    await log(user.id, "list_chats", "ok", 1 * HOUR);
    await log(user.id, "get_messages", "empty", 2 * HOUR);
    await log(user.id, "search_messages", "ok", 3 * HOUR);
    await log(user.id, "sync_chat_history", "pending", 4 * HOUR);
    await log(user.id, "get_messages", "blocked_permission", 5 * HOUR);
    await log(user.id, "send_message", "ok", 6 * HOUR);
    await log(user.id, "send_message", "ok", 7 * HOUR);
    await log(user.id, "send_message", "rate_limited", 8 * HOUR);
    await log(user.id, "send_message", "blocked_permission", 30 * 60_000, "Cursor");
    const s = await ctx.store.getMcpUsageSummary(user.id);
    expect(s.queries7d).toBe(5);
    expect(s.sentMessages7d).toBe(2);
    expect(s.totalCalls7d).toBe(9);
    expect(s.lastClientName).toBe("Cursor");
    expect(s.lastCallAt).toBeInstanceOf(Date);
    expect(Date.now() - s.lastCallAt!.getTime()).toBeLessThan(HOUR);
  });

  it("respeita a janela de 7 dias nas contagens, mas mantém a última chamada mais antiga", async () => {
    const user = await seedConnected("window@example.com");
    await log(user.id, "list_chats", "ok", 7 * DAY - 5 * 60_000, "Claude");
    await log(user.id, "send_message", "ok", 6 * DAY);
    await log(user.id, "list_chats", "ok", 7 * DAY + 10 * 60_000);
    await log(user.id, "send_message", "ok", 8 * DAY);
    const s = await ctx.store.getMcpUsageSummary(user.id);
    expect(s.queries7d).toBe(1);
    expect(s.sentMessages7d).toBe(1);
    expect(s.totalCalls7d).toBe(2);

    const old = await seedConnected("old@example.com");
    await log(old.id, "get_messages", "ok", 10 * DAY, "Claude");
    const s2 = await ctx.store.getMcpUsageSummary(old.id);
    expect(s2.totalCalls7d).toBe(0);
    expect(s2.lastClientName).toBe("Claude");
    expect(s2.lastCallAt).not.toBeNull();
  });

  it("isola por usuário e aceita outra janela em dias", async () => {
    const a = await seedConnected("a@example.com");
    const b = await seedConnected("b@example.com");
    await log(a.id, "list_chats", "ok", HOUR);
    await log(b.id, "list_chats", "ok", 3 * DAY);
    expect((await ctx.store.getMcpUsageSummary(a.id)).totalCalls7d).toBe(1);
    expect((await ctx.store.getMcpUsageSummary(b.id, 1)).totalCalls7d).toBe(0);
    expect((await ctx.store.getMcpUsageSummary(b.id)).totalCalls7d).toBe(1);
  });
});

describe("formatRelativeTime", () => {
  it("formata em PT-BR", () => {
    const now = new Date("2026-12-24T12:00:00Z");
    expect(formatRelativeTime(new Date(now.getTime() - 20_000), now)).toBe("agora");
    expect(formatRelativeTime(new Date(now.getTime() - 5 * 60_000), now)).toBe("há 5 min");
    expect(formatRelativeTime(new Date(now.getTime() - 3 * HOUR), now)).toBe("há 3 h");
    expect(formatRelativeTime(new Date(now.getTime() - 26 * HOUR), now)).toBe("ontem");
    expect(formatRelativeTime(new Date(now.getTime() - 4 * DAY), now)).toBe("há 4 dias");
    expect(formatRelativeTime(null, now)).toBe("");
  });
});

describe("painel: pílula do número vira botão com popover", () => {
  it("renderiza botão acessível, métricas, retenção, permissões e desconectar em todas as abas", async () => {
    const user = await seedConnected("panel@example.com", 6);
    await ctx.store.upsertChat(user.id, { jid: "5511911111111@s.whatsapp.net", name: "Lia", isGroup: false });
    await ctx.store.upsertChat(user.id, { jid: "5511922222222@s.whatsapp.net", name: "Bob", isGroup: false });
    await ctx.store.upsertChat(user.id, { jid: "5511933333333@s.whatsapp.net", name: "Ana", isGroup: false });
    await ctx.store.upsertChat(user.id, { jid: "120363000000000001@g.us", name: "Grupo", isGroup: true });
    await ctx.store.upsertChat(user.id, { jid: "status@broadcast", name: "", isGroup: true });
    await ctx.store.setChatPermission(user.id, "5511911111111@s.whatsapp.net", "reply");
    await ctx.store.setChatPermission(user.id, "5511922222222@s.whatsapp.net", "blocked");
    await log(user.id, "list_chats", "ok", HOUR, "Grok Bot");
    await log(user.id, "get_messages", "ok", 2 * HOUR, "Grok Bot");
    await log(user.id, "send_message", "ok", 10 * 60_000, "Grok Bot");

    const summary = await ctx.store.getPrivacySummary(user.id, { includeMessageCache: false });
    for (const tab of [undefined, "grupos", "agentes", "privacidade"]) {
      const html = await panel("panel@example.com", tab);
      expect(html).toContain('data-conn-status-toggle');
      expect(html).toMatch(/<button type="button" class="conn-pill conn-pill-btn"[^>]*aria-expanded="false"[^>]*aria-haspopup="dialog"[^>]*aria-controls="conn-status-popover"/);
      expect(html).toContain('id="conn-status-popover" role="dialog"');
      expect(html).toContain("conn-pill-chevron");
      expect(html).toContain("WhatsApp conectado");
      expect(html).toContain("Cache em memória: 6 horas");
      expect(html).toContain('data-stat="queries">2<');
      expect(html).toContain('data-stat="sent">1<');
      expect(html).toContain("há 10 min");
      expect(html).toContain("Grok Bot</span>");
      expect(html).toContain('data-perm="reply">' + summary.replyChats + "<");
      expect(html).toContain('data-perm="read">' + summary.readOnlyChats + "<");
      expect(html).toContain('data-perm="blocked">' + summary.blockedChats + "<");
      // Mesmo fluxo/confirmação de Privacidade e Configurações.
      expect(html).toMatch(/<form method="post" action="\/wipe" data-confirm-title="Desconectar e apagar tudo agora\?"[^>]*>\s*<button class="btn btn-danger-outline btn-sm conn-popover-disconnect"/);
      expect(html).toContain("Desconectar WhatsApp</button>");
    }
    expect(summary.replyChats).toBe(1);
    expect(summary.blockedChats).toBe(1);
  });

  it("mostra 'Nenhuma chamada recente' sem telemetria", async () => {
    await seedConnected("empty@example.com");
    const html = await panel("empty@example.com");
    expect(html).toContain("Nenhuma chamada recente");
    expect(html).toContain("Cache em memória: 24 horas");
    expect(html).toContain('data-stat="queries">0<');
  });

  it("mostra 3 dias, 5 dias e 7 dias no popover conforme a retenção", async () => {
    await seedConnected("three@example.com", 72);
    expect(await panel("three@example.com")).toContain("Cache em memória: 3 dias");
    await seedConnected("five@example.com", 120);
    expect(await panel("five@example.com")).toContain("Cache em memória: 5 dias");
    await seedConnected("week@example.com", 168);
    const html = await panel("week@example.com");
    expect(html).toContain("Cache em memória: 7 dias");
  });

  it("escapa o nome do assistente (definido pelo cliente OAuth)", async () => {
    const user = await seedConnected("xss@example.com");
    await log(user.id, "list_chats", "ok", HOUR, "<img src=x onerror=alert(1)>");
    const html = await panel("xss@example.com");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
