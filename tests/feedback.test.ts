import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const CLIENT_NAME = "Assistente Fictício";

interface Ctx { db: Db; store: Store; server: Server; base: string }
let ctx: Ctx;

interface FeedbackRow {
  id: string;
  user_id: string;
  email: string;
  text: string;
  sentiment: string | null;
  source: string;
  client_name: string | null;
  created_at: Date | string;
}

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
  await migrate(db); // idempotente
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const config = loadConfig({ NODE_ENV: "test", PUBLIC_BASE_URL: base, MESSAGE_ENCRYPTION_KEY: "a".repeat(64), TRANSCRIBE_PROVIDER: "none" });
  const store = new Store(db, config, new FakeWuzapi(), createTranscriber(config), new MemoryMessageCache());
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, server, base };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

function parseMcp(text: string) {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function oauth(email: string, scope = "mcp whatsapp.read whatsapp.send"): Promise<string> {
  const cookie = await testAuthCookie(email);
  const registered = await fetch(ctx.base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: ["http://localhost:9999/callback"], token_endpoint_auth_method: "none" }),
  });
  const client = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(ctx.base + "/oauth/authorize", {
    method: "POST",
    headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      decision: "allow",
      query: new URLSearchParams({
        response_type: "code", client_id: client.client_id, redirect_uri: "http://localhost:9999/callback",
        code_challenge: challenge, code_challenge_method: "S256", state: "xyz",
        scope, resource: ctx.base + "/mcp",
      }).toString(),
    }),
    redirect: "manual",
  });
  const code = new URL(authorize.headers.get("location")!).searchParams.get("code");
  const tokenResponse = await fetch(ctx.base + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: code ?? "", redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id, code_verifier: verifier, resource: ctx.base + "/mcp",
    }),
  });
  return ((await tokenResponse.json()) as { access_token: string }).access_token;
}

async function mcp(token: string, method: string, params: unknown) {
  const response = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return parseMcp(await response.text());
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
  return (await mcp(token, "tools/call", { name, arguments: args })) as { result?: { content: Array<{ text: string }>; isError?: boolean }; error?: unknown };
}

async function rows(userId?: string): Promise<FeedbackRow[]> {
  const result = userId
    ? await ctx.db.query<FeedbackRow>("SELECT * FROM feedback WHERE user_id = $1 ORDER BY created_at", [userId])
    : await ctx.db.query<FeedbackRow>("SELECT * FROM feedback ORDER BY created_at");
  return result.rows;
}

/** Insere feedbacks antigos direto no banco para simular janelas de tempo. */
async function seedFeedback(userId: string, email: string, text: string, ageSql: string) {
  await ctx.db.query(
    "INSERT INTO feedback (id, user_id, email, text, source, created_at) VALUES ($1, $2, $3, $4, 'panel', NOW() - $5::interval)",
    [randomBytes(8).toString("hex"), userId, email, text, ageSql],
  );
}

async function panelPost(email: string | null, body: Record<string, string>, origin?: string) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (email) headers.cookie = await testAuthCookie(email);
  if (origin !== undefined) headers.origin = origin;
  return fetch(ctx.base + "/feedback", { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" });
}

describe("send_feedback (MCP)", () => {
  it("grava e-mail, texto, sentimento, origem e nome do assistente, e confirma", async () => {
    const user = await ctx.store.ensureUser("ana@example.com");
    const token = await oauth("ana@example.com");
    const result = (await callTool(token, "send_feedback", { text: "  A busca funcionou muito bem.  ", sentiment: "positive" })).result!;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ ok: true });
    const saved = await rows(user.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      email: "ana@example.com",
      text: "A busca funcionou muito bem.",
      sentiment: "positive",
      source: "mcp",
      client_name: CLIENT_NAME,
    });
  });

  it("funciona com token só de leitura e não depende de WhatsApp conectado nem de permissões por conversa", async () => {
    await ctx.store.ensureUser("bia@example.com");
    const token = await oauth("bia@example.com", "mcp whatsapp.read");
    const result = (await callTool(token, "send_feedback", { text: "Transcrição de áudio falhou." })).result!;
    expect(result.isError).toBeFalsy();
    expect(await rows()).toHaveLength(1);
  });

  it("aparece no tools/list com descrição que pede para não incluir conteúdo de conversas", async () => {
    await ctx.store.ensureUser("caio@example.com");
    const token = await oauth("caio@example.com");
    const tools = (await mcp(token, "tools/list", {})).result.tools as Array<{ name: string; description: string }>;
    const tool = tools.find((t) => t.name === "send_feedback");
    expect(tool?.description).toContain("Nunca inclua conteúdo de mensagens");
  });

  it("valida tamanho: vazio, só espaços/controle e acima de 1.000 caracteres", async () => {
    await ctx.store.ensureUser("duda@example.com");
    const token = await oauth("duda@example.com");
    const empty = (await callTool(token, "send_feedback", { text: "   " })).result!;
    expect(empty.isError).toBe(true);
    expect(empty.content[0]!.text).toContain("Escreva seu feedback");
    const control = (await callTool(token, "send_feedback", { text: "\u0000\u0007\u200B" })).result!;
    expect(control.isError).toBe(true);
    const long = (await callTool(token, "send_feedback", { text: "a".repeat(1001) })).result!;
    expect(long.isError).toBe(true);
    expect(long.content[0]!.text).toContain("1.000 caracteres");
    expect(await rows()).toHaveLength(0);
    const ok = (await callTool(token, "send_feedback", { text: "b".repeat(1000) })).result!;
    expect(ok.isError).toBeFalsy();
    expect(await rows()).toHaveLength(1);
  });

  it("remove caracteres de controle antes de gravar", async () => {
    await ctx.store.ensureUser("eva@example.com");
    const token = await oauth("eva@example.com");
    await callTool(token, "send_feedback", { text: "linha 1\u0000\nlinha\u0007 2" });
    expect((await rows())[0]!.text).toBe("linha 1\nlinha 2");
  });

  it("não grava o texto do feedback na telemetria mcp_call_log", async () => {
    await ctx.store.ensureUser("fabio@example.com");
    const token = await oauth("fabio@example.com");
    await callTool(token, "send_feedback", { text: "texto-secreto-do-feedback" });
    await callTool(token, "send_feedback", { text: "texto-secreto-do-feedback" });
    let logs: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100 && logs.length < 2; i++) {
      logs = (await ctx.db.query<Record<string, unknown>>("SELECT * FROM mcp_call_log ORDER BY id")).rows;
      if (logs.length < 2) await new Promise((r) => setTimeout(r, 20));
    }
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.tool_name)).toEqual(["send_feedback", "send_feedback"]);
    expect(logs[0]).toMatchObject({ outcome: "ok", error_code: null });
    expect(logs[1]).toMatchObject({ outcome: "error", error_code: "feedback_duplicate" });
    expect(JSON.stringify(logs)).not.toContain("texto-secreto");
  });
});

describe("anti-spam de feedback (por usuário, painel + MCP juntos)", () => {
  it("recusa texto idêntico do mesmo usuário em 24h, mas aceita de outro usuário", async () => {
    const user = await ctx.store.ensureUser("gabi@example.com");
    const other = await ctx.store.ensureUser("hugo@example.com");
    const token = await oauth("gabi@example.com");
    expect((await callTool(token, "send_feedback", { text: "Mesmo texto" })).result!.isError).toBeFalsy();
    const dup = await panelPost("gabi@example.com", { text: " Mesmo texto ", from: "panel" }, new URL(ctx.base).origin);
    expect(dup.headers.get("location")).toContain("notice=feedback_duplicate");
    expect(await rows(user.id)).toHaveLength(1);
    expect((await ctx.store.submitFeedback({ userId: other.id, text: "Mesmo texto", source: "panel" })).ok).toBe(true);
    await ctx.db.query("UPDATE feedback SET created_at = NOW() - INTERVAL '25 hours' WHERE user_id = $1", [user.id]);
    expect((await ctx.store.submitFeedback({ userId: user.id, text: "Mesmo texto", source: "mcp" })).ok).toBe(true);
  });

  it("limita a 5 por hora somando painel e MCP", async () => {
    const user = await ctx.store.ensureUser("iris@example.com");
    const token = await oauth("iris@example.com");
    for (let i = 0; i < 3; i++) {
      expect((await callTool(token, "send_feedback", { text: "mcp " + i })).result!.isError).toBeFalsy();
    }
    for (let i = 0; i < 2; i++) {
      const res = await panelPost("iris@example.com", { text: "painel " + i, from: "panel" }, new URL(ctx.base).origin);
      expect(res.headers.get("location")).toContain("notice=feedback_sent");
    }
    const sixth = (await callTool(token, "send_feedback", { text: "sexto" })).result!;
    expect(sixth.isError).toBe(true);
    expect(sixth.content[0]!.text).toContain("muitos feedbacks na última hora");
    const sixthPanel = await panelPost("iris@example.com", { text: "sexto painel", from: "panel" }, new URL(ctx.base).origin);
    expect(sixthPanel.headers.get("location")).toContain("notice=feedback_rate_limited_hour");
    expect(await rows(user.id)).toHaveLength(5);
    await ctx.db.query("UPDATE feedback SET created_at = NOW() - INTERVAL '2 hours' WHERE user_id = $1", [user.id]);
    expect((await ctx.store.submitFeedback({ userId: user.id, text: "depois da hora", source: "mcp" })).ok).toBe(true);
  });

  it("limita a 20 por dia", async () => {
    const user = await ctx.store.ensureUser("joao@example.com");
    for (let i = 0; i < 20; i++) {
      await seedFeedback(user.id, user.email, "antigo " + i, 2 + (i % 20) + " hours");
    }
    const result = await ctx.store.submitFeedback({ userId: user.id, text: "vigésimo primeiro", source: "mcp" });
    expect(result).toMatchObject({ ok: false, code: "rate_limited_day" });
    if (!result.ok) expect(result.message).toContain("muitos feedbacks hoje");
    expect(await rows(user.id)).toHaveLength(20);
    await ctx.db.query("UPDATE feedback SET created_at = NOW() - INTERVAL '30 hours' WHERE user_id = $1", [user.id]);
    expect((await ctx.store.submitFeedback({ userId: user.id, text: "novo dia", source: "mcp" })).ok).toBe(true);
  });

  it("envios simultâneos não furam o limite por hora", async () => {
    const user = await ctx.store.ensureUser("kelly@example.com");
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ctx.store.submitFeedback({ userId: user.id, text: "paralelo " + i, source: "mcp" })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(await rows(user.id)).toHaveLength(5);
  });
});

describe("feedback pelo painel", () => {
  it("mostra o formulário nas configurações gerais e na tela de conexão", async () => {
    const cookie = await testAuthCookie("lia@example.com");
    await ctx.store.ensureUser("lia@example.com");
    const page = await fetch(ctx.base + "/", { headers: { cookie } });
    const html = await page.text();
    expect(html).toContain('action="/feedback"');
    expect(html).toContain("Enviar feedback");
  });

  it("grava com CSRF válido (mesma origem) e redireciona com aviso de sucesso", async () => {
    const user = await ctx.store.ensureUser("marcos@example.com");
    const res = await panelPost("marcos@example.com", { text: "Painel está ótimo", from: "panel" }, new URL(ctx.base).origin);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?notice=feedback_sent");
    expect((await rows(user.id))[0]).toMatchObject({ email: "marcos@example.com", text: "Painel está ótimo", source: "panel", client_name: null });
    const page = await fetch(ctx.base + "/?notice=feedback_sent", { headers: { cookie: await testAuthCookie("marcos@example.com") } });
    expect(await page.text()).toContain("Feedback enviado. Obrigado");
  });

  async function seedConnected(email: string): Promise<{ id: string }> {
    const user = await ctx.store.ensureUser(email);
    const key = ctx.store.config.messageEncryptionKey;
    await ctx.db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [
        user.id,
        ctx.store.phoneHash("5511999999999"),
        encryptText(key, "5511999999999"),
        "w1",
        encryptText(key, "tok-1"),
        sha256Hex("sec-1"),
      ],
    );
    return user;
  }

  it("feedback enviado a partir de Privacidade preserva a aba e mostra o aviso inline e no topo", async () => {
    await seedConnected("privacidade-feedback@example.com");
    const res = await panelPost(
      "privacidade-feedback@example.com",
      { text: "A aba de privacidade está clara", from: "panel", tab: "privacidade" },
      new URL(ctx.base).origin,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?tab=privacidade&notice=feedback_sent");
    expect(res.headers.get("location")).not.toContain("#privacy-feedback");
    const cookie = await testAuthCookie("privacidade-feedback@example.com");
    const page = await fetch(ctx.base + "/?tab=privacidade&notice=feedback_sent", { headers: { cookie } });
    const html = await page.text();
    expect(html).toContain("Privacidade e Dados");
    expect(html).toContain('id="privacy-feedback"');
    expect(html).toContain('name="tab" value="privacidade"');
    expect(html).toMatch(/notice-banner" role="status">[\s\S]*?Feedback enviado\. Obrigado/);
    const feedbackStart = html.indexOf('id="privacy-feedback"');
    const feedbackSection = html.slice(feedbackStart, html.indexOf("</section>", feedbackStart));
    expect(feedbackSection).toContain("Feedback enviado. Obrigado");
    expect(feedbackSection).toMatch(/role="status"[^>]*>[\s\S]*?Feedback enviado\. Obrigado/);
  });

  it("aviso de sessão renovada do feedback fica no topo da aba Privacidade e não duplica no formulário", async () => {
    await seedConnected("privacidade-renovada@example.com");
    const cookie = await testAuthCookie("privacidade-renovada@example.com");
    const page = await fetch(ctx.base + "/?tab=privacidade&notice=feedback_session_renewed", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    const message = "A ação não foi realizada porque a sessão precisou ser renovada. Tente novamente.";
    expect(html).toContain('<a href="/?tab=privacidade" class="is-active" aria-current="page">');
    expect(html).toContain('id="privacy-feedback"');
    expect(html).not.toMatch(/\bRAM\b/);

    const modalStart = html.indexOf('id="settings-modal"');
    const bannerIndex = html.indexOf(message);
    expect(bannerIndex).toBeGreaterThan(-1);
    expect(bannerIndex).toBeLessThan(modalStart);
    expect(html).toMatch(/class="callout callout-warn notice-banner" role="status"[^>]*>[\s\S]*?A ação não foi realizada porque a sessão precisou ser renovada\. Tente novamente\./);

    const feedbackStart = html.indexOf('id="privacy-feedback"');
    const feedbackSection = html.slice(feedbackStart, html.indexOf("</section>", feedbackStart));
    expect(feedbackSection).not.toContain(message);
    expect(html.match(new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).toHaveLength(1);
  });

  it("feedback enviado de outra aba preserva a aba informada no campo oculto", async () => {
    await seedConnected("grupos-feedback@example.com");
    const res = await panelPost(
      "grupos-feedback@example.com",
      { text: "A aba de grupos funciona", from: "panel", tab: "grupos" },
      new URL(ctx.base).origin,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?tab=grupos&notice=feedback_sent");
    const page = await fetch(ctx.base + "/?tab=grupos&notice=feedback_sent", {
      headers: { cookie: await testAuthCookie("grupos-feedback@example.com") },
    });
    const html = await page.text();
    expect(html).toContain("Grupos: só leitura por padrão");
    expect(html).toContain("Feedback enviado. Obrigado");
    expect(html).not.toContain('id="privacy-feedback"');
  });

  it("recusa POST de outra origem (CSRF) e não grava", async () => {
    await ctx.store.ensureUser("nina@example.com");
    const res = await panelPost("nina@example.com", { text: "csrf", from: "panel" }, "https://evil.example");
    expect(res.status).toBe(403);
    const noOrigin = await panelPost("nina@example.com", { text: "csrf", from: "panel" });
    expect(noOrigin.status).toBe(403);
    expect(await rows()).toHaveLength(0);
  });

  it("sem login não grava", async () => {
    const res = await panelPost(null, { text: "anônimo", from: "panel" }, new URL(ctx.base).origin);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2F");
    expect(await rows()).toHaveLength(0);

    const privacy = await panelPost(
      null,
      { text: "anônimo", from: "panel", tab: "privacidade" },
      new URL(ctx.base).origin,
    );
    expect(privacy.status).toBe(302);
    expect(privacy.headers.get("location")).toBe(
      `/login?next=${encodeURIComponent("/?tab=privacidade&notice=feedback_session_renewed#privacy-feedback")}`,
    );
    expect(await rows()).toHaveLength(0);
  });

  it("texto vazio volta com aviso de erro", async () => {
    await ctx.store.ensureUser("otavio@example.com");
    const res = await panelPost("otavio@example.com", { text: "  ", from: "pairing" }, new URL(ctx.base).origin);
    expect(res.headers.get("location")).toContain("notice=feedback_empty");
    const page = await fetch(ctx.base + "/?notice=feedback_empty", { headers: { cookie: await testAuthCookie("otavio@example.com") } });
    const html = await page.text();
    expect(html).toContain("Escreva seu feedback antes de enviar.");
    expect(html).toMatch(/callout callout-warn notice-banner" role="alert">/);
    expect(html).toContain("m21.73 18");
    const noticeIndex = html.indexOf("Escreva seu feedback antes de enviar.");
    const cardIndex = html.indexOf('class="pair-card');
    expect(cardIndex).toBeGreaterThan(-1);
    expect(noticeIndex).toBeGreaterThan(cardIndex);
  });
});

describe("exclusão de dados", () => {
  it("apagar a conta remove os feedbacks (cascade)", async () => {
    const user = await ctx.store.ensureUser("paula@example.com");
    await ctx.store.submitFeedback({ userId: user.id, text: "feedback da paula", source: "panel" });
    await ctx.db.query("DELETE FROM users WHERE id = $1", [user.id]);
    expect(await rows()).toHaveLength(0);
  });

  it("desconectar e apagar tudo remove os feedbacks do usuário", async () => {
    const user = await ctx.store.ensureUser("rui@example.com");
    const other = await ctx.store.ensureUser("sara@example.com");
    await ctx.store.submitFeedback({ userId: user.id, text: "feedback do rui", source: "mcp" });
    await ctx.store.submitFeedback({ userId: other.id, text: "feedback da sara", source: "mcp" });
    await disconnectAndWipe(ctx.store, user.id);
    expect(await rows(user.id)).toHaveLength(0);
    expect(await rows(other.id)).toHaveLength(1);
  });
});

describe("privacidade", () => {
  it("a política de privacidade menciona o feedback com e-mail e texto", async () => {
    const page = await fetch(ctx.base + "/privacidade");
    const html = await page.text();
    expect(html).toContain("Feedback sobre o Zapiro");
    expect(html).not.toMatch(/\bRAM\b/);
  });
});
