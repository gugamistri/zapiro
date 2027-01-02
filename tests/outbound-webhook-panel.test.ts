import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { decryptText, encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { OutboundWebhookDispatcher } from "../src/outbound-webhook.js";
import type { OutboundWebhookHttpRequest } from "../src/outbound-webhook-url.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const GROUP = "120363000000000001@g.us";
const BOB = "5511922222222@s.whatsapp.net";
const URL_HOOK = "https://hooks.example.test/outbound";

let db: Db;
let store: Store;
let config: AppConfig;
let dispatcher: OutboundWebhookDispatcher;
let server: Server;
let base: string;
let calls: OutboundWebhookHttpRequest[];
let responder: (req: OutboundWebhookHttpRequest, callNumber: number) => { status: number } | Promise<{ status: number }>;
let cookie: string;
let userId: string;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  config = loadConfig({
    NODE_ENV: "test",
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
    OUTBOUND_WEBHOOK_DEBOUNCE_MS: "200",
    OUTBOUND_WEBHOOK_MAX_ATTEMPTS: "1",
    OUTBOUND_WEBHOOK_RETRY_BASE_MS: "5",
    OUTBOUND_WEBHOOK_DISABLE_AFTER: "10",
  });
  const wuz = new FakeWuzapi();
  store = new Store(db, config, wuz, createTranscriber(config));
  calls = [];
  responder = () => ({ status: 200 });
  dispatcher = new OutboundWebhookDispatcher(store, {
    resolver: async () => ["93.184.216.34"],
    transport: async (req) => {
      calls.push(req);
      return responder(req, calls.length);
    },
  });
  const app = createApp({ config, store, auth: createTestAuth(), outboundWebhook: dispatcher });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
  const user = await store.ensureUser("painel-webhook@example.com");
  userId = user.id;
  await db.query(
    `INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status)
     VALUES ($1,$2,$3,$4,$5,$6,'connected')`,
    [
      userId,
      store.phoneHash("5511999999999"),
      encryptText(config.messageEncryptionKey, "5511999999999"),
      "w1",
      encryptText(config.messageEncryptionKey, "tok-1"),
      sha256Hex("sec-1"),
    ],
  );
  cookie = testAuthCookie("painel-webhook@example.com");
});

afterEach(async () => {
  dispatcher.stop();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

function origin(): string {
  return new URL(base).origin;
}

function postForm(
  path: string,
  fields: Record<string, string | string[]> = {},
  options: { cookie?: string | null; origin?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  const cookieValue = options.cookie === undefined ? cookie : options.cookie;
  if (cookieValue) headers.cookie = cookieValue;
  const originValue = options.origin === undefined ? origin() : options.origin;
  if (originValue) headers.origin = originValue;
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      for (const item of value) body.append(key, item);
    } else {
      body.append(key, value);
    }
  }
  return fetch(base + path, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
  });
}

async function getPanel(notice?: string): Promise<string> {
  const query = notice ? `/?tab=privacidade&notice=${notice}` : "/?tab=privacidade";
  const res = await fetch(`${base}${query}`, { headers: { cookie } });
  expect(res.status).toBe(200);
  return res.text();
}

function extractSecret(html: string): string {
  const match = /<code data-outbound-secret>([^<]+)<\/code>/.exec(html);
  if (!match) throw new Error("segredo não encontrado no HTML");
  return match[1]!;
}

function extractPanel(html: string, id: string): string {
  const marker = `id="${id}"`;
  const markerIndex = html.indexOf(marker);
  if (markerIndex === -1) throw new Error(`painel ${id} não encontrado no HTML`);
  const start = html.lastIndexOf("<div", markerIndex);
  const end = html.indexOf("</div>", markerIndex);
  if (start === -1 || end === -1) throw new Error(`painel ${id} malformado no HTML`);
  return html.slice(start, end + "</div>".length);
}

function visibleWithoutPanels(html: string): string {
  return html.replace(/<div[^>]*data-sync-history-tooltip-panel[^>]*>[\s\S]*?<\/div>/g, "");
}

function expectPrivacyTabActive(html: string): void {
  expect(html).toContain('<a href="/?tab=privacidade" class="is-active" aria-current="page">');
  expect(html).toContain('<a href="/?tab=conversas">');
  expect(html).not.toMatch(/<a href="\/\?tab=conversas"[^>]*aria-current/);
}

const OUTBOUND_SESSION_LOGIN =
  "/login?next=%2F%3Ftab%3Dprivacidade%26notice%3Doutbound_session_renewed%23outbound-webhook";

async function createWebhook(fields: Record<string, string> = {}): Promise<{ secret: string; html: string }> {
  const res = await postForm("/settings/outbound-webhook", {
    url: URL_HOOK,
    chat_scope: "allowed",
    ...fields,
  });
  expect(res.status).toBe(200);
  const html = await res.text();
  const secret = extractSecret(html);
  return { secret, html };
}

describe("painel do webhook de saída", () => {
  it("mostra a seção em PT-BR depois de Sincronizar histórico e antes de Controle e exclusão, sem a palavra RAM", async () => {
    const html = await getPanel();
    const sync = html.indexOf("Sincronizar histórico");
    const section = html.indexOf("Webhook de saída");
    const control = html.indexOf("Controle e exclusão");
    expect(sync).toBeGreaterThan(-1);
    expect(section).toBeGreaterThan(sync);
    expect(control).toBeGreaterThan(section);
    expect(html).toContain('action="/settings/outbound-webhook"');
    expect(html).toContain('name="chat_scope" value="allowed"');
    expect(html).toContain('name="chat_scope" value="reply"');
    expect(html).toContain('name="chat_kind" value="all" checked');
    expect(html).toContain('name="chat_kind" value="contacts"');
    expect(html).toContain('name="chat_kind" value="groups"');
    expect(html).toContain('name="mentions_only"');
    const introPanel = extractPanel(html, "outbound-webhook-intro-tooltip");
    expect(introPanel).toContain("conversa liberada, isto é, contato individual ou grupo");
    expect(introPanel).toContain("não leva texto, mídia, legenda nem telefone do remetente");
    expect(introPanel).toContain("<code>chat_id</code>");
    expect(introPanel).toContain("<code>get_messages</code>");
    expect(introPanel).toContain("60 segundos");
    const mentionsPanel = extractPanel(html, "outbound-webhook-mentions-tooltip");
    expect(mentionsPanel).toContain("Menção direta é típica de grupos");
    expect(mentionsPanel).toContain("@todos");
    expect(mentionsPanel).toContain("@all");
    const chatKindPanel = extractPanel(html, "outbound-webhook-chat-kind-tooltip");
    expect(chatKindPanel).toContain("Contatos e grupos mantém o comportamento atual.");
    expect(chatKindPanel).toContain("Só contatos ignora grupos.");
    expect(chatKindPanel).toContain("Só grupos ignora conversas individuais.");
    expect(chatKindPanel).toContain("combina com o filtro de conversas liberadas");
    const signingPanel = extractPanel(html, "outbound-webhook-signing-tooltip");
    expect(signingPanel).toContain("O payload é assinado com HMAC-SHA256");
    expect(signingPanel).toContain("300 segundos");
    expect(signingPanel).toContain("20 entregas");
    expect(signingPanel).toContain("nunca inclui o conteúdo");
    const urlPanel = extractPanel(html, "outbound-webhook-url-tooltip");
    expect(urlPanel).toContain("HTTPS pública");
    expect(urlPanel).toContain("locais, privados ou reservados");
    expect(urlPanel).toContain("redirecionamentos não são seguidos");
    expect(html).toContain('aria-describedby="outbound-webhook-url-hint outbound-webhook-url-tooltip"');
    const savePanel = extractPanel(html, "outbound-webhook-save-tooltip");
    expect(savePanel).toContain('role="tooltip"');
    expect(savePanel).toMatch(/\bhidden\b/);
    expect(savePanel).toContain("Salvar webhook");
    const visible = visibleWithoutPanels(html);
    expect(visible).toContain("Avisa sua URL em contato ou grupo liberado, sem enviar o conteúdo.");
    expect(visible).toContain("contatos individuais e grupos, em “Só leitura” ou “Ler e enviar”.");
    expect(visible).toContain("Somente “Ler e enviar”");
    expect(visible).toContain("contatos individuais e grupos com envio liberado.");
    expect(visible).toContain("Tipo de conversa");
    expect(visible).toContain("Contatos e grupos");
    expect(visible).toContain("Só contatos");
    expect(visible).toContain("Só grupos");
    expect(visible).toContain("O padrão avisa contatos e grupos.");
    expect(visible).toContain("Use uma URL HTTPS pública.");
    expect(visible).toContain("Menções gerais não contam.");
    expect(visible).toContain("Avisos assinados; histórico sem conteúdo.");
    expect(visible).not.toContain("Menção direta é típica de grupos");
    expect(visible).not.toContain("não leva texto, mídia, legenda nem telefone do remetente");
    expect(visible).not.toContain("O payload é assinado com HMAC-SHA256");
    // Sem webhook: sem segredo mascarado, ações ou aviso de auto-desativação.
    expect(visible).not.toContain("Segredo do webhook");
    expect(visible).not.toContain("Segredo atual:");
    expect(visible).not.toContain("Desativar webhook");
    expect(visible).not.toContain("Enviar evento de teste");
    expect(visible).not.toContain("Rotacionar segredo");
    expect(html).not.toContain('id="outbound-webhook-enabled-tooltip"');
    expect(html).not.toContain('id="outbound-webhook-reactivate-tooltip"');
    expect(html).not.toContain('id="outbound-webhook-test-tooltip"');
    expect(html).not.toContain('id="outbound-webhook-rotate-tooltip"');
    expect(html).not.toContain('id="outbound-webhook-delete-tooltip"');
    expect(visible).not.toContain("O webhook foi desativado automaticamente");
    expect(visible).toContain("Nenhuma entrega registrada ainda.");
    expect(visible).toContain("Falhas consecutivas:");
    expect(html).not.toMatch(/\bRAM\b/);
    expect(html).toContain("Desconectar e apagar tudo");
    expect(html).toContain("webhook de saída");
    expect(html).not.toContain("webhooks.example.test/outbound");
  });

  it("mostra as ações só com ícone, aria-label, tooltip acessível e confirmações atuais", async () => {
    await createWebhook();
    const html = await getPanel();
    const expected = [
      { id: "outbound-webhook-save-tooltip", label: "Salvar webhook" },
      { id: "outbound-webhook-enabled-tooltip", label: "Desativar webhook" },
      { id: "outbound-webhook-test-tooltip", label: "Enviar evento de teste" },
      { id: "outbound-webhook-rotate-tooltip", label: "Rotacionar segredo" },
      { id: "outbound-webhook-delete-tooltip", label: "Remover webhook" },
    ];
    for (const item of expected) {
      expect(html.match(new RegExp(`id="${item.id}"`, "g")) ?? [], `id duplicado: ${item.id}`).toHaveLength(1);
      const panel = extractPanel(html, item.id);
      expect(panel).toContain('role="tooltip"');
      expect(panel).toMatch(/\bhidden\b/);
      expect(panel).toContain(item.label);

      const buttonMatch = new RegExp(`<button[^>]*aria-describedby="${item.id}"[^>]*>([\\s\\S]*?)<\\/button>`).exec(html);
      expect(buttonMatch, `botão de ${item.id} não encontrado`).not.toBeNull();
      const button = buttonMatch![0];
      const inner = buttonMatch![1]!;
      expect(button).toContain('type="submit"');
      expect(button).toContain(`aria-label="${item.label}"`);
      expect(button).toContain("data-sync-history-tooltip-action-trigger");
      expect(button).not.toContain("data-sync-history-tooltip-trigger");
      expect(button).not.toContain("aria-expanded");
      expect(button).not.toMatch(/\stitle=/);
      expect(inner).toContain("<svg");
      expect(inner).toContain('aria-hidden="true"');
      expect(inner.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "").trim()).toBe("");
    }
    expect(html).toContain('aria-label="Salvar webhook"');
    const deleteButton = /<button[^>]*aria-describedby="outbound-webhook-delete-tooltip"[^>]*>/.exec(html)?.[0] ?? "";
    expect(deleteButton).toContain("btn-danger");
    expect(deleteButton).not.toContain("btn-danger-outline");
    expect(html).toContain('data-confirm-title="Rotacionar segredo do webhook?"');
    expect(html).toContain('data-confirm-body="O segredo anterior deixa de valer imediatamente. O novo segredo será exibido uma única vez."');
    expect(html).toContain('data-confirm-label="Rotacionar segredo"');
    expect(html).toContain('data-confirm-title="Remover webhook de saída?"');
    expect(html).toContain('data-confirm-body="Remove a URL, o segredo e o histórico de entregas do webhook de saída. Você pode configurar outro depois."');
    expect(html).toContain('data-confirm-label="Remover webhook"');
    const visible = visibleWithoutPanels(html);
    expect(visible).toContain('aria-label="Salvar webhook"');
    expect(visible).toContain('aria-label="Desativar webhook"');
    expect(visible).toContain('aria-label="Enviar evento de teste"');
    expect(visible).toContain('aria-label="Rotacionar segredo"');
    expect(visible).toContain('aria-label="Remover webhook"');
    expect(visible).not.toContain(">Salvar webhook<");
    expect(visible).not.toContain(">Desativar webhook<");
  });

  it("valida URLs com mensagens exatas, exige sessão e CSRF, e salva mostrando o segredo uma única vez", async () => {
    const invalidCases: Array<[Record<string, string>, string]> = [
      [{ url: "" }, "Informe a URL do webhook."],
      [{ url: "   " }, "Informe a URL do webhook."],
      [{ url: "http://hooks.example.test/outbound" }, "A URL do webhook deve começar com https://."],
      [{ url: "https://user:pass@hooks.example.test/outbound" }, "A URL do webhook não pode conter usuário ou senha."],
      [{ url: "https://127.0.0.1/hook" }, "Não é permitido usar endereço local, privado ou reservado no webhook."],
      [{ url: "https://localhost/hook" }, "Não é permitido usar endereço local, privado ou reservado no webhook."],
      [{ url: `https://hooks.example.test/${"a".repeat(2050)}` }, "A URL do webhook é longa demais."],
      [{ url: "https://exa mple.test/hook" }, "A URL do webhook é inválida."],
    ];
    for (const [fields, message] of invalidCases) {
      const res = await postForm("/settings/outbound-webhook", { chat_scope: "allowed", ...fields });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain(message);
      expect(visibleWithoutPanels(html)).toContain(message);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect((await db.query("SELECT 1 FROM outbound_webhooks WHERE user_id = $1", [userId])).rows).toHaveLength(0);

    // Sem sessão redireciona para login com retorno seguro à seção do webhook.
    const outboundLoginLocation =
      "/login?next=%2F%3Ftab%3Dprivacidade%26notice%3Doutbound_session_renewed%23outbound-webhook";
    for (const path of [
      "/settings/outbound-webhook",
      "/settings/outbound-webhook/enabled",
      "/settings/outbound-webhook/rotate",
      "/settings/outbound-webhook/test",
      "/settings/outbound-webhook/reactivate",
      "/settings/outbound-webhook/delete",
    ]) {
      const anon = await postForm(path, {}, { cookie: null });
      expect(anon.status).toBe(302);
      expect(anon.headers.get("location")).toBe(outboundLoginLocation);
    }

    // CSRF: origem diferente, ausente ou cruzada é recusada sem salvar.
    const cross = await postForm("/settings/outbound-webhook", { url: URL_HOOK, chat_scope: "allowed" }, { origin: "https://evil.example" });
    expect(cross.status).toBe(403);
    expect(await cross.json()).toEqual({ error: "origem não permitida" });
    const missing = await postForm("/settings/outbound-webhook", { url: URL_HOOK, chat_scope: "allowed" }, { origin: null });
    expect(missing.status).toBe(403);
    const enabledCsrf = await postForm("/settings/outbound-webhook/delete", {}, { origin: "https://evil.example" });
    expect(enabledCsrf.status).toBe(403);
    expect((await db.query("SELECT 1 FROM outbound_webhooks WHERE user_id = $1", [userId])).rows).toHaveLength(0);

    // Criação: HTML no-store com segredo uma única vez; banco guarda só secret_enc.
    const created = await postForm("/settings/outbound-webhook", {
      url: URL_HOOK,
      chat_scope: "reply",
      mentions_only: "1",
    });
    expect(created.status).toBe(200);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(created.headers.get("location")).toBeNull();
    const createdHtml = await created.text();
    const secret = extractSecret(createdHtml);
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(createdHtml).toContain("Copie agora: este segredo aparece só uma vez");
    const createdVisible = visibleWithoutPanels(createdHtml);
    expect(createdVisible).toContain("Segredo do webhook");
    expect(createdVisible).toContain("Copie agora: este segredo aparece só uma vez");
    expect(createdVisible).toContain(secret);
    expect(extractPanel(createdHtml, "outbound-webhook-intro-tooltip")).not.toContain(secret);
    // Segredo completo aparece uma única vez, só no <code>, e nunca em atributo data-copy.
    expect(createdHtml.split(secret)).toHaveLength(2);
    expect(createdHtml).not.toContain(`data-copy="${secret}"`);
    expect(createdHtml).not.toContain(`data-copy='${secret}'`);
    // Botão de copiar: só ícone, aria-label, tooltip no padrão e aria-live.
    const copyButtonMatch = /<button[^>]*aria-label="Copiar segredo"[^>]*>([\s\S]*?)<\/button>/.exec(createdHtml);
    expect(copyButtonMatch).not.toBeNull();
    const copyButton = copyButtonMatch![0];
    expect(copyButton).toContain('type="button"');
    expect(copyButton).toContain("data-outbound-copy");
    expect(copyButton).toContain('aria-describedby="outbound-webhook-copy-tooltip"');
    expect(copyButton).not.toContain("formaction=");
    expect(copyButton).not.toContain("data-copy=");
    expect(copyButtonMatch![1]).toContain("<svg");
    expect(copyButtonMatch![1]).toContain('aria-hidden="true"');
    const copyPanel = extractPanel(createdHtml, "outbound-webhook-copy-tooltip");
    expect(copyPanel).toContain('role="tooltip"');
    expect(copyPanel).toMatch(/\bhidden\b/);
    expect(copyPanel).toContain("Copiar segredo");
    expect(createdHtml).toContain('aria-live="polite"');
    expect(createdHtml).toContain('class="callout callout-ok outbound-webhook-secret-callout" role="group" aria-label="Segredo do webhook"');
    expect(createdHtml).not.toMatch(/outbound-webhook-secret-callout"[^>]*role="status"/);
    expect(createdHtml).toContain("data-outbound-copy-error");
    expect(createdHtml).toMatch(/data-outbound-copy-error[^>]*\bhidden\b/);
    expect(createdHtml).toContain("Selecione o segredo e copie.");
    // Aviso inline de sucesso na própria seção, com role=status.
    const createdSectionStart = createdHtml.indexOf('id="outbound-webhook"');
    const createdSectionEnd = createdHtml.indexOf("</section>", createdSectionStart);
    const createdSection = createdHtml.slice(createdSectionStart, createdSectionEnd);
    expect(createdSection).toContain("Webhook de saída salvo.");
    expect(createdSection).toMatch(/role="status"[^>]*>[\s\S]*?Webhook de saída salvo\./);
    const createdNotice = /<div class="callout callout-ok inline-notice" role="status" data-inline-notice>([\s\S]*?)<\/div><\/div>/.exec(createdHtml);
    expect(createdNotice).not.toBeNull();
    expect(createdNotice![1]).toContain("Webhook de saída salvo.");
    const row = await db.query<{ url: string; secret_enc: string; chat_scope: string; chat_kind: string; mentions_only: boolean; enabled: boolean }>(
      "SELECT url, secret_enc, chat_scope, chat_kind, mentions_only, enabled FROM outbound_webhooks WHERE user_id = $1",
      [userId],
    );
    expect(row.rows[0]).toMatchObject({ url: URL_HOOK, chat_scope: "reply", chat_kind: "all", mentions_only: true, enabled: true });
    expect(row.rows[0]!.secret_enc).not.toBe(secret);
    expect(row.rows[0]!.secret_enc).not.toContain(secret);
    expect(decryptText(config.messageEncryptionKey, row.rows[0]!.secret_enc)).toBe(secret);

    // Recarregar o painel não mostra o segredo completo, só whsec_ + 4 últimos.
    const reload = await getPanel();
    expect(reload).not.toContain(secret);
    expect(reload).toContain(`whsec_…${secret.slice(-4)}`);
    expect(visibleWithoutPanels(reload)).toContain(`whsec_…${secret.slice(-4)}`);
    expect(visibleWithoutPanels(reload)).toContain("Ativado");
    expect(reload).not.toContain('aria-label="Copiar segredo"');
    expect(reload).not.toContain("data-outbound-copy");
    expect(reload).not.toMatch(/\bRAM\b/);
  });

  it("valida chat_kind com mensagens exatas, preserva rascunho e salva contacts/groups", async () => {
    const invalidCases: Array<{ fields: Record<string, string | string[]>; message: string }> = [
      { fields: { url: URL_HOOK, chat_scope: "allowed", chat_kind: "" }, message: "Escolha o tipo de conversa do webhook." },
      { fields: { url: URL_HOOK, chat_scope: "allowed", chat_kind: "   " }, message: "Escolha o tipo de conversa do webhook." },
      { fields: { url: URL_HOOK, chat_scope: "allowed", chat_kind: ["all", "groups"] }, message: "O tipo de conversa do webhook é inválido." },
      { fields: { url: URL_HOOK, chat_scope: "allowed", chat_kind: "foo" }, message: "O tipo de conversa do webhook é inválido." },
      { fields: { url: URL_HOOK, chat_scope: "allowed", chat_kind: "ALL" }, message: "O tipo de conversa do webhook é inválido." },
      { fields: { url: URL_HOOK, chat_scope: "allowed", chat_kind: "contact" }, message: "O tipo de conversa do webhook é inválido." },
    ];
    for (const item of invalidCases) {
      const res = await postForm("/settings/outbound-webhook", item.fields);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const html = await res.text();
      expect(visibleWithoutPanels(html)).toContain(item.message);
      expect(html).toContain(`value="${URL_HOOK}"`);
      expect(html).toContain('name="chat_kind" value="all" checked');
    }
    expect((await db.query("SELECT 1 FROM outbound_webhooks WHERE user_id = $1", [userId])).rows).toHaveLength(0);

    // Erro de URL com chat_kind válido preserva o rádio escolhido.
    const badUrl = await postForm("/settings/outbound-webhook", {
      url: "http://hooks.example.test/outbound",
      chat_scope: "reply",
      chat_kind: "groups",
      mentions_only: "1",
    });
    expect(badUrl.status).toBe(400);
    const badUrlHtml = await badUrl.text();
    expect(visibleWithoutPanels(badUrlHtml)).toContain("A URL do webhook deve começar com https://.");
    expect(badUrlHtml).toContain('name="chat_kind" value="groups" checked');
    expect(badUrlHtml).toContain('name="chat_scope" value="reply" checked');
    expect(badUrlHtml).toContain('name="mentions_only" value="1" checked');
    expect(badUrlHtml).toContain("http://hooks.example.test/outbound");

    // Criação com groups; formulário antigo sem chat_kind preserva o valor salvo ao atualizar.
    const created = await postForm("/settings/outbound-webhook", {
      url: URL_HOOK,
      chat_scope: "allowed",
      chat_kind: "groups",
    });
    expect(created.status).toBe(200);
    expect(await created.text()).toContain('name="chat_kind" value="groups" checked');
    expect((await db.query<{ chat_kind: string }>("SELECT chat_kind FROM outbound_webhooks WHERE user_id = $1", [userId])).rows[0]?.chat_kind).toBe("groups");

    const preserve = await postForm("/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "allowed",
    });
    expect(preserve.status).toBe(302);
    expect((await db.query<{ chat_kind: string }>("SELECT chat_kind FROM outbound_webhooks WHERE user_id = $1", [userId])).rows[0]?.chat_kind).toBe("groups");

    const changed = await postForm("/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "allowed",
      chat_kind: "contacts",
    });
    expect(changed.status).toBe(302);
    const changedPanel = await getPanel();
    expect(changedPanel).toContain('name="chat_kind" value="contacts" checked');
    expect((await db.query<{ chat_kind: string }>("SELECT chat_kind FROM outbound_webhooks WHERE user_id = $1", [userId])).rows[0]?.chat_kind).toBe("contacts");

    // Evento de teste ignora o filtro de tipo de conversa.
    const tested = await postForm("/settings/outbound-webhook/test");
    expect(tested.status).toBe(302);
    expect(tested.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_test_sent#outbound-webhook");
    expect(calls).toHaveLength(1);
    expect(Object.keys(JSON.parse(calls[0]!.body)).sort()).toEqual(["account_ref", "delivery_id", "event", "sent_at"]);
  });

  it("salvar alterações existentes redireciona com aviso; ativar/desativar e testar seguem os avisos", async () => {
    const { secret } = await createWebhook();
    // Atualizar URL/filtros sem rotacionar segredo.
    const updated = await postForm("/settings/outbound-webhook", {
      url: "https://hooks2.example.test/outbound",
      chat_scope: "allowed",
    });
    expect(updated.status).toBe(302);
    expect(updated.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_saved#outbound-webhook");
    const afterSave = await getPanel("outbound_saved");
    expect(afterSave).toContain("Webhook de saída salvo.");
    expect(afterSave).toContain("https://hooks2.example.test/outbound");
    expect(afterSave).not.toContain(secret);
    // Aviso inline na seção do webhook, sem duplicar no banner do topo.
    const afterSaveStart = afterSave.indexOf('id="outbound-webhook"');
    const afterSaveEnd = afterSave.indexOf("</section>", afterSaveStart);
    const afterSaveSection = afterSave.slice(afterSaveStart, afterSaveEnd);
    expect(afterSaveSection).toContain("Webhook de saída salvo.");
    expect(afterSaveSection).toMatch(/role="status"[^>]*>[\s\S]*?Webhook de saída salvo\./);
    expect(afterSave.match(/Webhook de saída salvo\./g) ?? []).toHaveLength(1);
    expect(afterSave).not.toContain("notice-banner");

    // Desativar / ativar.
    const disabled = await postForm("/settings/outbound-webhook/enabled", { enabled: "0" });
    expect(disabled.status).toBe(302);
    expect(disabled.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_disabled#outbound-webhook");
    const afterDisabled = await getPanel("outbound_disabled");
    expect(afterDisabled).toContain("Webhook de saída desativado.");
    expect(afterDisabled).not.toContain("notice-banner");
    expect((await dispatcher.getPanelData(userId)).enabled).toBe(false);

    // Teste com webhook desativado exibe mensagem exata no painel.
    const testDisabled = await postForm("/settings/outbound-webhook/test");
    expect(testDisabled.status).toBe(400);
    const testDisabledHtml = await testDisabled.text();
    expect(testDisabledHtml).toContain("O webhook está desativado. Reative-o antes de enviar o teste.");
    expect(visibleWithoutPanels(testDisabledHtml)).toContain("O webhook está desativado. Reative-o antes de enviar o teste.");
    expect(calls).toHaveLength(0);

    const enabled = await postForm("/settings/outbound-webhook/enabled", { enabled: "1" });
    expect(enabled.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_enabled#outbound-webhook");
    const afterEnabled = await getPanel("outbound_enabled");
    expect(afterEnabled).toContain("Webhook de saída ativado.");
    expect(afterEnabled).not.toContain("notice-banner");

    // Teste com sucesso: redireciona e envia webhook.test sem campos de conversa.
    const tested = await postForm("/settings/outbound-webhook/test");
    expect(tested.status).toBe(302);
    expect(tested.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_test_sent#outbound-webhook");
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0]!.body);
    expect(Object.keys(body).sort()).toEqual(["account_ref", "delivery_id", "event", "sent_at"]);
    const noticePage = await fetch(`${base}/?tab=privacidade&notice=outbound_test_sent`, { headers: { cookie } });
    const noticeHtml = await noticePage.text();
    expect(noticeHtml).toContain("Evento de teste enviado.");
    expect(noticeHtml).toContain('id="sync-history"');
    expect(noticeHtml).toContain('id="privacy-control"');
    expect(noticeHtml).toContain('id="privacy-mode"');
    expect(noticeHtml).toContain('id="privacy-retention"');

    // Teste com falha: responde 200 HTML da aba com o erro específico no alerta, sem auto-desativar.
    responder = () => ({ status: 503 });
    const failed = await postForm("/settings/outbound-webhook/test");
    expect(failed.status).toBe(200);
    expect(failed.headers.get("location")).toBeNull();
    expect(failed.headers.get("cache-control")).toBe("no-store");
    const failedHtml = await failed.text();
    const failedStart = failedHtml.indexOf('id="outbound-webhook"');
    const failedEnd = failedHtml.indexOf("</section>", failedStart);
    const failedSection = failedHtml.slice(failedStart, failedEnd);
    expect(failedSection).toContain("O receptor respondeu HTTP 503.");
    expect(failedSection).toMatch(/role="alert"[^>]*>[\s\S]*?O receptor respondeu HTTP 503\./);
    expect(failedHtml).not.toContain("O evento de teste falhou. Veja o status da última entrega.");
    const failedVisible = visibleWithoutPanels(failedHtml);
    expect(failedVisible).toContain("O receptor respondeu HTTP 503.");
    expect(failedVisible).toContain("Última entrega:");
    expect(failedHtml).not.toContain("notice-banner");
    const status = await dispatcher.getPanelData(userId);
    expect(status).toMatchObject({ enabled: true, consecutiveFailures: 0, lastHttpStatus: 503, lastDeliveryOk: false });
  });

  it("rotacionar mostra segredo novo uma vez e invalida o anterior; remover apaga configuração e histórico", async () => {
    const { secret: oldSecret } = await createWebhook();
    await postForm("/settings/outbound-webhook/test");
    expect(calls).toHaveLength(1);
    const rotated = await postForm("/settings/outbound-webhook/rotate");
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get("cache-control")).toBe("no-store");
    expect(rotated.headers.get("location")).toBeNull();
    const rotatedHtml = await rotated.text();
    const newSecret = extractSecret(rotatedHtml);
    expect(newSecret).not.toBe(oldSecret);
    expect(rotatedHtml).not.toContain(oldSecret);
    expect(rotatedHtml).toContain("Copie agora: este segredo aparece só uma vez");
    expect(rotatedHtml).toContain("Segredo do webhook rotacionado.");
    expect(rotatedHtml).toContain('aria-label="Copiar segredo"');
    expect(rotatedHtml.split(newSecret)).toHaveLength(2);
    const rotatedStart = rotatedHtml.indexOf('id="outbound-webhook"');
    const rotatedEnd = rotatedHtml.indexOf("</section>", rotatedStart);
    const rotatedSection = rotatedHtml.slice(rotatedStart, rotatedEnd);
    expect(rotatedSection).toContain("Segredo do webhook rotacionado.");
    expect(rotatedSection).toMatch(/role="status"[^>]*>[\s\S]*?Segredo do webhook rotacionado\./);
    const reload = await getPanel();
    expect(reload).not.toContain(newSecret);
    expect(reload).not.toContain(oldSecret);
    expect(reload).toContain(`whsec_…${newSecret.slice(-4)}`);
    expect(reload).not.toContain("data-outbound-copy");

    // Assinatura nova confere com o segredo novo e não com o anterior.
    responder = () => ({ status: 200 });
    const tested = await postForm("/settings/outbound-webhook/test");
    expect(tested.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_test_sent#outbound-webhook");
    const call = calls[1]!;
    const timestamp = call.headers["X-Zapiro-Timestamp"]!;
    const expectedNew = `t=${timestamp},v1=${createHmac("sha256", newSecret).update(`${timestamp}.${call.body}`).digest("hex")}`;
    const expectedOld = `t=${timestamp},v1=${createHmac("sha256", oldSecret).update(`${timestamp}.${call.body}`).digest("hex")}`;
    expect(call.headers["X-Zapiro-Signature"]).toBe(expectedNew);
    expect(call.headers["X-Zapiro-Signature"]).not.toBe(expectedOld);
    expect(timingSafeEqual(Buffer.from(call.headers["X-Zapiro-Signature"]!), Buffer.from(expectedNew))).toBe(true);

    // Remover.
    const deleted = await postForm("/settings/outbound-webhook/delete");
    expect(deleted.status).toBe(302);
    expect(deleted.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_deleted#outbound-webhook");
    const afterDeleted = await getPanel("outbound_deleted");
    expect(afterDeleted).toContain("Webhook de saída removido.");
    expect(afterDeleted).not.toContain("notice-banner");
    const remaining = await db.query<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM outbound_webhooks WHERE user_id = $1) + (SELECT COUNT(*) FROM outbound_webhook_deliveries WHERE user_id = $1) AS n",
      [userId],
    );
    expect(Number(remaining.rows[0]!.n)).toBe(0);
    const none = await postForm("/settings/outbound-webhook/delete");
    expect(none.status).toBe(400);
    expect(await none.text()).toContain("Não há webhook de saída para remover.");
    const noWebhookEnable = await postForm("/settings/outbound-webhook/enabled", { enabled: "1" });
    expect(noWebhookEnable.status).toBe(400);
    const noWebhookEnableHtml = await noWebhookEnable.text();
    expect(noWebhookEnableHtml).toContain("Não há webhook de saída para ativar ou desativar.");
    expect(noWebhookEnableHtml).toMatch(/role="alert"[^>]*>[\s\S]*?Não há webhook de saída para ativar ou desativar\./);
    const noWebhookReactivate = await postForm("/settings/outbound-webhook/reactivate");
    expect(noWebhookReactivate.status).toBe(400);
    const noWebhookReactivateHtml = await noWebhookReactivate.text();
    expect(noWebhookReactivateHtml).toContain("Não há webhook de saída para reativar.");
    expect(noWebhookReactivateHtml).toMatch(/role="alert"[^>]*>[\s\S]*?Não há webhook de saída para reativar\./);
    const noUrlTest = await postForm("/settings/outbound-webhook/test");
    expect(noUrlTest.status).toBe(400);
    expect(await noUrlTest.text()).toContain("Salve uma URL de webhook antes de enviar o teste.");
  });

  it("mostra aviso de auto-desativação com reativar; revogar agente não apaga o webhook", async () => {
    await createWebhook();
    await db.query(
      `UPDATE outbound_webhooks
       SET enabled = FALSE, consecutive_failures = 10, disabled_reason = 'consecutive_failures',
           disabled_at = NOW(), last_delivery_at = NOW(), last_delivery_ok = FALSE,
           last_http_status = 500, last_error = 'O receptor respondeu HTTP 500.'
       WHERE user_id = $1`,
      [userId],
    );
    const html = await getPanel();
    expect(html).toContain("O webhook foi desativado automaticamente após 10 falhas seguidas.");
    expect(html).toContain('id="outbound-webhook-reactivate-form" method="post" action="/settings/outbound-webhook/reactivate"');
    expect(html).toContain('aria-label="Reativar webhook"');
    expect(html).toContain('aria-describedby="outbound-webhook-reactivate-tooltip"');
    const reactivateButton = /<button[^>]*aria-describedby="outbound-webhook-reactivate-tooltip"[^>]*>/.exec(html)?.[0] ?? "";
    expect(reactivateButton).toContain('form="outbound-webhook-reactivate-form"');
    expect(reactivateButton).toContain('formaction="/settings/outbound-webhook/reactivate"');
    expect(reactivateButton).toContain('formmethod="post"');
    const reactivatePanel = extractPanel(html, "outbound-webhook-reactivate-tooltip");
    expect(reactivatePanel).toContain('role="tooltip"');
    expect(reactivatePanel).toMatch(/\bhidden\b/);
    expect(reactivatePanel).toContain("Reativar webhook");
    expect(html).toContain('aria-label="Ativar webhook"');
    expect(html).toContain("Falhas consecutivas: <strong>10</strong>");
    expect(html).toContain("O receptor respondeu HTTP 500.");
    expect(html).toContain("HTTP 500");
    const visible = visibleWithoutPanels(html);
    expect(visible).toContain("O webhook foi desativado automaticamente após 10 falhas seguidas.");
    expect(visible).toContain("Reative para voltar a receber avisos. A contagem de falhas consecutivas será zerada.");
    expect(visible).toContain('aria-label="Reativar webhook"');
    expect(visible).toContain('aria-label="Ativar webhook"');
    expect(visible).toContain("Falhas consecutivas: <strong>10</strong>");
    expect(visible).toContain("O receptor respondeu HTTP 500.");
    expect(visible).toContain("HTTP 500");

    const reactivated = await postForm("/settings/outbound-webhook/reactivate");
    expect(reactivated.status).toBe(302);
    expect(reactivated.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_reactivated#outbound-webhook");
    const state = await dispatcher.getPanelData(userId);
    expect(state).toMatchObject({ enabled: true, consecutiveFailures: 0, disabledReason: null, disabledAt: null });
    const after = await getPanel("outbound_reactivated");
    expect(after).toContain("Webhook de saída reativado. A contagem de falhas foi zerada.");
    expect(after).not.toContain("notice-banner");

    // Revogar agente OAuth não remove o webhook de saída (pertence à conta).
    await db.query(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1,$2,$3)",
      ["client-webhook", "Assistente", "[]"],
    );
    await db.query(
      "INSERT INTO oauth_tokens (token_hash, client_id, user_id, resource, scope, expires_at) VALUES ($1,$2,$3,$4,$5, NOW() + INTERVAL '1 day')",
      [sha256Hex("token-webhook"), "client-webhook", userId, `${base}/mcp`, "mcp"],
    );
    const revoked = await postForm("/agents/revoke", { client_id: "client-webhook" });
    expect(revoked.status).toBe(302);
    expect(revoked.headers.get("location")).toBe("/?tab=agentes&notice=agent_revoked");
    const token = await db.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM oauth_tokens WHERE token_hash = $1", [sha256Hex("token-webhook")]);
    expect(token.rows[0]!.revoked_at).not.toBeNull();
    expect((await db.query("SELECT 1 FROM outbound_webhooks WHERE user_id = $1", [userId])).rows).toHaveLength(1);
  });

  it("wipe cancela entrega em debounce e apaga as duas tabelas; confirmação cita a configuração do webhook", async () => {
    await createWebhook();
    await store.upsertChat(userId, { jid: GROUP, name: "Grupo", isGroup: true });
    const panel = await getPanel();
    expect(panel).toContain("incluindo a configuração e o histórico do webhook de saída");
    await store.ingestWebhookEvent(userId, {
      Info: {
        ID: "wipe-live",
        Chat: GROUP,
        Sender: BOB,
        PushName: "Bob",
        Timestamp: new Date().toISOString(),
        IsGroup: true,
      },
      Message: { conversation: "mensagem que não pode vazar" },
    });
    const wiped = await postForm("/wipe");
    expect(wiped.status).toBe(302);
    expect(wiped.headers.get("location")).toBe("/?notice=wiped");
    const pairingPage = await fetch(`${base}/?notice=wiped`, { headers: { cookie } });
    expect(pairingPage.status).toBe(200);
    const pairingHtml = await pairingPage.text();
    expect(pairingHtml).toContain("WhatsApp desconectado e todos os dados locais foram apagados.");
    expect(pairingHtml).toMatch(/notice-banner" role="status">[\s\S]*?WhatsApp desconectado e todos os dados locais foram apagados\./);
    const wipeNoticeIndex = pairingHtml.indexOf("WhatsApp desconectado e todos os dados locais foram apagados.");
    const wipeCardIndex = pairingHtml.indexOf('class="pair-card');
    expect(wipeCardIndex).toBeGreaterThan(-1);
    expect(wipeNoticeIndex).toBeLessThan(wipeCardIndex);
    await sleep(260);
    expect(calls).toHaveLength(0);
    const remaining = await db.query<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM outbound_webhooks WHERE user_id = $1) + (SELECT COUNT(*) FROM outbound_webhook_deliveries WHERE user_id = $1) AS n",
      [userId],
    );
    expect(Number(remaining.rows[0]!.n)).toBe(0);
  });

  it("ignora notice desconhecido, vazio ou com tipo inválido sem inventar banner", async () => {
    const queries = [
      "/?tab=privacidade&notice=desconhecido",
      "/?tab=privacidade&notice=",
      "/?tab=privacidade&notice=a&notice=b",
      "/?tab=privacidade&notice[foo]=bar",
      "/?tab=privacidade&notice[toString]=x",
    ];
    for (const query of queries) {
      const res = await fetch(base + query, { headers: { cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Webhook de saída");
      expect(html).not.toContain("[object Object]");
      expect(html).not.toContain("notice-banner");
      expect(html).not.toContain("inline-notice");
    }
  });

  it("mantém a aba Privacidade ativa em erros e respostas HTML de criação e rotação", async () => {
    const noWebhookTest = await postForm("/settings/outbound-webhook/test");
    expect(noWebhookTest.status).toBe(400);
    const noWebhookTestHtml = await noWebhookTest.text();
    expect(noWebhookTestHtml).toContain("Salve uma URL de webhook antes de enviar o teste.");
    expectPrivacyTabActive(noWebhookTestHtml);

    const urlError = await postForm("/settings/outbound-webhook", { url: "" });
    expect(urlError.status).toBe(400);
    const urlErrorHtml = await urlError.text();
    expect(urlErrorHtml).toContain("Informe a URL do webhook.");
    expectPrivacyTabActive(urlErrorHtml);

    expectPrivacyTabActive((await createWebhook()).html);

    const rotated = await postForm("/settings/outbound-webhook/rotate");
    expect(rotated.status).toBe(200);
    const rotatedHtml = await rotated.text();
    expect(rotatedHtml).toContain("Segredo do webhook rotacionado.");
    expectPrivacyTabActive(rotatedHtml);
  });

  it("POST de teste sem cookie válido não envia nada e preserva o webhook", async () => {
    const { secret } = await createWebhook();
    const before = await db.query<{ url: string; secret_enc: string; chat_scope: string; chat_kind: string; mentions_only: boolean; enabled: boolean }>(
      "SELECT url, secret_enc, chat_scope, chat_kind, mentions_only, enabled FROM outbound_webhooks WHERE user_id = $1",
      [userId],
    );
    expect(before.rows).toHaveLength(1);

    const cases: Array<{ cookie: string | null; fields: Record<string, string | string[]> }> = [
      { cookie: null, fields: {} },
      { cookie: "wa_test_clerk=", fields: {} },
      { cookie: "wa_test_clerk=sem-arroba", fields: { url: URL_HOOK } },
      { cookie: null, fields: { url: ["https://evil.example/hook", URL_HOOK], chat_kind: ["all", "groups"], enabled: "talvez" } },
      { cookie: null, fields: { url: "", chat_scope: "reply", chat_kind: "" } },
    ];
    for (const item of cases) {
      const res = await postForm("/settings/outbound-webhook/test", item.fields, { cookie: item.cookie });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(OUTBOUND_SESSION_LOGIN);
    }

    const saveAnon = await postForm("/settings/outbound-webhook", {
      url: "https://evil.example/hook",
      chat_kind: ["all", "groups"],
    }, { cookie: "wa_test_clerk=" });
    expect(saveAnon.status).toBe(302);
    expect(saveAnon.headers.get("location")).toBe(OUTBOUND_SESSION_LOGIN);

    expect(calls).toHaveLength(0);
    const after = await db.query<{ url: string; secret_enc: string; chat_scope: string; chat_kind: string; mentions_only: boolean; enabled: boolean }>(
      "SELECT url, secret_enc, chat_scope, chat_kind, mentions_only, enabled FROM outbound_webhooks WHERE user_id = $1",
      [userId],
    );
    expect(after.rows).toEqual(before.rows);
    expect(after.rows[0]!.secret_enc).not.toContain(secret);
  });

  it("aplica o mesmo next em variações de caixa/barra final e mantém CSRF antes do login", async () => {
    for (const path of ["/settings/outbound-webhook/test/", "/SETTINGS/OUTBOUND-WEBHOOK/TEST"]) {
      const anon = await postForm(path, {}, { cookie: null });
      expect(anon.status).toBe(302);
      expect(anon.headers.get("location")).toBe(OUTBOUND_SESSION_LOGIN);

      const csrf = await postForm(path, {}, { cookie: null, origin: "https://evil.example" });
      expect(csrf.status).toBe(403);
      expect(await csrf.json()).toEqual({ error: "origem não permitida" });
    }
  });

  it("login com next da Privacidade redireciona ao painel, mostra aviso na seção e não reexecuta o POST", async () => {
    await createWebhook();
    const nextPath = "/?tab=privacidade&notice=outbound_session_renewed#outbound-webhook";
    const login = await fetch(`${base}/login?next=${encodeURIComponent(nextPath)}`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe(nextPath);

    const page = await fetch(`${base}/?tab=privacidade&notice=outbound_session_renewed`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expectPrivacyTabActive(html);
    const message = "A ação não foi realizada porque a sessão precisou ser renovada. Tente novamente.";
    const sectionStart = html.indexOf('id="outbound-webhook"');
    const sectionEnd = html.indexOf("</section>", sectionStart);
    const section = html.slice(sectionStart, sectionEnd);
    expect(section).toContain(message);
    expect(section).toMatch(/role="alert"[^>]*>[\s\S]*?A ação não foi realizada porque a sessão precisou ser renovada\. Tente novamente\./);
    expect(html.match(new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).toHaveLength(1);
    expect(html).not.toContain("notice-banner");
    expect(html).not.toMatch(/\bRAM\b/);
    expect(calls).toHaveLength(0);

    // Um novo toque, já com sessão, executa a ação normalmente.
    const retried = await postForm("/settings/outbound-webhook/test");
    expect(retried.status).toBe(302);
    expect(retried.headers.get("location")).toBe("/?tab=privacidade&notice=outbound_test_sent#outbound-webhook");
    expect(calls).toHaveLength(1);
  });

  it("associa cada botão só com ícone ao próprio formulário, sem aninhar formulários", async () => {
    const { html: createdHtml } = await createWebhook();
    const copyButton = /<button[^>]*aria-label="Copiar segredo"[^>]*>/.exec(createdHtml)?.[0] ?? "";
    expect(copyButton).toContain('type="button"');
    expect(copyButton).not.toContain("formaction=");

    const html = await getPanel();
    const sectionStart = html.indexOf('id="outbound-webhook"');
    const sectionEnd = html.indexOf("</section>", sectionStart);
    const section = html.slice(sectionStart, sectionEnd);
    const forms = [...section.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)];
    expect(forms.length).toBeGreaterThan(0);
    for (const form of forms) {
      expect(form[1]).not.toContain("<form");
    }
    expect((section.match(/<form\b/g) ?? []).length).toBe((section.match(/<\/form>/g) ?? []).length);

    const expected = [
      { tooltipId: "outbound-webhook-save-tooltip", label: "Salvar webhook", formId: "outbound-webhook-save-form", action: "/settings/outbound-webhook" },
      { tooltipId: "outbound-webhook-enabled-tooltip", label: "Desativar webhook", formId: "outbound-webhook-enabled-form", action: "/settings/outbound-webhook/enabled" },
      { tooltipId: "outbound-webhook-test-tooltip", label: "Enviar evento de teste", formId: "outbound-webhook-test-form", action: "/settings/outbound-webhook/test" },
      { tooltipId: "outbound-webhook-rotate-tooltip", label: "Rotacionar segredo", formId: "outbound-webhook-rotate-form", action: "/settings/outbound-webhook/rotate" },
      { tooltipId: "outbound-webhook-delete-tooltip", label: "Remover webhook", formId: "outbound-webhook-delete-form", action: "/settings/outbound-webhook/delete" },
    ];
    for (const item of expected) {
      expect(html.match(new RegExp(`id="${item.formId}"`, "g")) ?? [], `id duplicado: ${item.formId}`).toHaveLength(1);
      const formTag = new RegExp(`<form\\b[^>]*id="${item.formId}"[^>]*>`).exec(section)?.[0] ?? "";
      expect(formTag, `formulário de ${item.formId}`).not.toBe("");
      expect(formTag).toContain('method="post"');
      expect(formTag).toContain(`action="${item.action}"`);

      const button = new RegExp(`<button[^>]*aria-describedby="${item.tooltipId}"[^>]*>`, "g").exec(html)?.[0] ?? "";
      expect(button, `botão de ${item.tooltipId}`).not.toBe("");
      expect(button).toContain('type="submit"');
      expect(button).toContain(`aria-label="${item.label}"`);
      expect(button).toContain(`form="${item.formId}"`);
      expect(button).toContain(`formaction="${item.action}"`);
      expect(button).toContain('formmethod="post"');
    }
    const saveForm = /<form\b[^>]*id="outbound-webhook-save-form"[^>]*>([\s\S]*?)<\/form>/.exec(section)?.[1] ?? "";
    expect(saveForm).toContain('aria-describedby="outbound-webhook-save-tooltip"');
    const deleteForm = /<form\b[^>]*id="outbound-webhook-delete-form"[^>]*>/.exec(section)?.[0] ?? "";
    expect(deleteForm).toContain('data-confirm-title="Remover webhook de saída?"');
    expect(deleteForm).toContain('data-confirm-label="Remover webhook"');
    const rotateForm = /<form\b[^>]*id="outbound-webhook-rotate-form"[^>]*>/.exec(section)?.[0] ?? "";
    expect(rotateForm).toContain('data-confirm-title="Rotacionar segredo do webhook?"');
    expect(rotateForm).toContain('data-confirm-label="Rotacionar segredo"');
  });

  it("assets do cliente implementam cópia com fallback, aria-live e rolagem pós-POST em 390 px", () => {
    const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(js).toContain("navigator.clipboard");
    expect(js).toContain("writeText");
    expect(js).toContain('document.execCommand("copy")');
    expect(js).toContain("textarea");
    expect(js).toContain("data-outbound-secret");
    expect(js).toContain("data-outbound-copy");
    expect(js).toContain("Segredo copiado.");
    expect(js).toContain("Não foi possível copiar o segredo. Selecione o texto e copie manualmente.");
    expect(js).not.toContain('textarea.setAttribute("aria-hidden"');
    expect(js).toContain("data-outbound-copy-error");
    expect(js).toContain("showError");
    expect(js).toContain("scrollRestoration");
    expect(js).toContain("pageshow");
    expect(js).toContain("prefers-reduced-motion");
    expect(js).toContain("window.innerHeight");
    expect(js).toMatch(/feedbackBottom[\s\S]*?return section/);
    expect(js).not.toMatch(/console\./);
    expect(js).not.toMatch(/getAttribute\(["']data-outbound-secret["']\)/);

    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.outbound-webhook-secret-row\s*\{[^}]*display:\s*flex/s);
    expect(css).toMatch(/\.outbound-webhook-secret-row code\s*\{[^}]*word-break:\s*break-all/s);
    expect(css).toMatch(/#outbound-webhook[\s\S]*scroll-margin-top:\s*4\.75rem/);
    const copyButtonBlock = /\.btn\.outbound-webhook-copy-btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(copyButtonBlock).toContain("min-width: 40px");
    expect(copyButtonBlock).toContain("min-height: 40px");
    const tagOptionsBlock = /\.outbound-webhook-tag-options\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(tagOptionsBlock).toContain("flex-wrap: wrap");
    const tagOptionBlock = /\.outbound-webhook-tag-option\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(tagOptionBlock).toContain("max-width: 100%");
    expect(tagOptionBlock).toContain("min-height: 44px");
    const tagOptionTextBlock = /\.outbound-webhook-tag-options-group \.outbound-webhook-filter > span\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(tagOptionTextBlock).toContain("overflow-wrap: anywhere");
    expect(css).toMatch(/@media \(max-width: 640px\) \{[\s\S]*#outbound-webhook[\s\S]*scroll-margin-top:\s*7rem/);
  });

  it("páginas públicas, README e SECURITY descrevem o webhook sem a palavra RAM", async () => {
    const privacyRes = await fetch(`${base}/privacidade`);
    const privacy = await privacyRes.text();
    expect(privacyRes.status).toBe(200);
    expect(privacy).toContain("1 de janeiro de 2027");
    expect(privacy).toContain("Webhook de saída");
    expect(privacy).toContain("get_messages");
    expect(privacy).toContain("chat_id");
    expect(privacy).toContain("300 segundos");
    expect(privacy).toContain("HMAC-SHA256");
    expect(privacy).toContain("Desconectar e apagar tudo");
    expect(privacy).not.toMatch(/\bRAM\b/);

    const securityRes = await fetch(`${base}/seguranca`);
    const security = await securityRes.text();
    expect(securityRes.status).toBe(200);
    expect(security).toContain("1 de janeiro de 2027");
    expect(security).toContain("Webhook de saída");
    expect(security).toContain("DNS rebinding");
    expect(security).toContain("redirecionamentos");
    expect(security).toContain("AES-256-GCM");
    expect(security).toContain("X-Zapiro-Signature");
    expect(security).not.toMatch(/\bRAM\b/);

    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain("Webhook de saída");
    expect(readme).toContain("X-Zapiro-Signature");
    expect(readme).toContain("createHmac");
    expect(readme).toContain("timingSafeEqual");
    expect(readme).toContain("300");
    expect(readme).toContain("get_messages");
    expect(readme).toContain("chat_id");
    expect(readme).toContain("dados pessoais");
    expect(readme).not.toMatch(/\bRAM\b/);

    const securityDoc = readFileSync(new URL("../SECURITY.md", import.meta.url), "utf8");
    expect(securityDoc).toContain("SSRF");
    expect(securityDoc).toContain("DNS rebinding");
    expect(securityDoc).toContain("redirecionamentos");
    expect(securityDoc).toContain("whsec_");
    expect(securityDoc).toContain("Desconectar e apagar tudo");
    expect(securityDoc).not.toMatch(/\bRAM\b/);
  });
});
