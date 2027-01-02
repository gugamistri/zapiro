import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { MCP_TOOL_NAMES, mcpServerInfo } from "../src/mcp.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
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
  const wuz = new FakeWuzapi();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(
    db,
    config,
    wuz,
    createTranscriber(config, async () => "transcrição"),
  );
  const app = createApp({
    config,
    store,
    auth: createTestAuth(),
  });
  const server = await listen(app, port);
  ctx = { db, store, wuz, server, base };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function login(email: string): Promise<string> {
  return testAuthCookie(email);
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function oauthToken(cookie: string): Promise<string> {
  const registered = await fetch(`${ctx.base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "teste",
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await registered.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const authorize = await fetch(`${ctx.base}/oauth/authorize`, {
    method: "POST",
    headers: {
      cookie,
      origin: new URL(ctx.base).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      decision: "allow",
      query: new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: "http://localhost:9999/callback",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "xyz",
        scope: "mcp whatsapp.read whatsapp.send",
        resource: `${ctx.base}/mcp`,
      }).toString(),
    }),
    redirect: "manual",
  });
  const location = authorize.headers.get("location");
  if (!location) throw new Error(`authorize falhou ${authorize.status}`);
  const code = new URL(location).searchParams.get("code");
  const tokenResponse = await fetch(`${ctx.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${ctx.base}/mcp`,
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string; error?: string };
  if (!tokens.access_token) throw new Error(`token falhou ${JSON.stringify(tokens)}`);
  return tokens.access_token;
}

async function mcp(token: string, method: string, params?: unknown) {
  const response = await fetch(`${ctx.base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

function parseMcp(text: string): any {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  ctx.wuz.loggedIn = true;
  ctx.wuz.connected = true;
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  return user;
}

function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ");
}

describe("aba Agentes: prompt pronto e endereço secundário", () => {
  it("mostra o prompt dinâmico com Copiar prompt e o endereço em forma secundária, sem jargão MCP", async () => {
    await seedConnected("prompt@example.com");
    const cookie = await login("prompt@example.com");
    const res = await fetch(`${ctx.base}/?tab=agentes`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    const mcpUrl = `${ctx.base}/mcp`;
    const prompt = `Conecte o Zapiro em ${mcpUrl}, com o nome "Zapiro", para acessar meu WhatsApp. Depois de conectar, me mostre alguns exemplos práticos do que você pode fazer com as minhas conversas autorizadas.`;
    const escapedPrompt = `Conecte o Zapiro em ${mcpUrl}, com o nome &quot;Zapiro&quot;, para acessar meu WhatsApp. Depois de conectar, me mostre alguns exemplos práticos do que você pode fazer com as minhas conversas autorizadas.`;

    expect(html).toContain(escapedPrompt);
    expect(html).toContain(`data-copy="${escapedPrompt}"`);
    expect(html.replace(/&quot;/g, '"')).toContain(prompt);
    expect(html).toContain("Copiar prompt");
    expect(html).toContain(`data-copy="${mcpUrl}"`);
    expect(html).toContain("Copiar endereço");
    expect(html).toContain("Copie o prompt e cole no assistente");
    expect(html).toContain("No Grok Bot (SpaceX.ai), Dots (OpenAI), Duet (Anthropic), Muse (Meta) ou outro assistente compatível.");
    expect(html).toContain("Autorize o acesso");
    expect(html).toContain("Veja exemplos e peça");
    expect(html).toContain("O assistente sugere o que pode fazer com as conversas que você liberou.");
    expect(html).toContain("Copie o prompt acima e cole no seu assistente");
    expect(visibleText(html)).not.toMatch(/\bMCP\b/);
  });

  it('pede explicitamente o nome "Zapiro" no prompt copiável e no guia', async () => {
    await seedConnected("nome-zapiro@example.com");
    const cookie = await login("nome-zapiro@example.com");
    const res = await fetch(`${ctx.base}/?tab=agentes`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    const decodedHtml = html.replace(/&quot;/g, '"');
    expect(decodedHtml).toContain('com o nome "Zapiro"');
    expect(decodedHtml).toContain('adicione nas configurações de conectores do assistente com o nome "Zapiro"');
  });

  it("escapa o data-copy como atributo e impede injeção", async () => {
    await seedConnected("escape@example.com");
    const cookie = await login("escape@example.com");
    const originalBase = ctx.store.config.publicBaseUrl;
    ctx.store.config.publicBaseUrl = 'https://example.com/" onmouseover="alert(1)';
    try {
      const res = await fetch(`${ctx.base}/?tab=agentes`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      const escapedUrl = "https://example.com/&quot; onmouseover=&quot;alert(1)/mcp";
      expect(html).toContain(`data-copy="Conecte o Zapiro em ${escapedUrl}, com o nome &quot;Zapiro&quot;, para acessar meu WhatsApp.`);
      expect(html).toContain(`data-copy="${escapedUrl}"`);
      expect(html).not.toContain('" onmouseover="');
      expect(html).not.toContain('data-copy="Conecte o Zapiro em https://example.com/" onmouseover=');
    } finally {
      ctx.store.config.publicBaseUrl = originalBase;
    }
  });
});

describe("servidor MCP: instructions e prompts", () => {
  it("initialize retorna instructions com exemplos e as 4 ferramentas, e capabilities incluem prompts", async () => {
    const cookie = await login("init@example.com");
    const token = await oauthToken(cookie);
    const response = await mcp(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "teste", version: "1.0.0" },
    });
    expect(response.status).toBe(200);
    const payload = parseMcp(response.text);
    const instructions = payload.result.instructions as string;
    expect(typeof instructions).toBe("string");
    expect(instructions).toMatch(/exemplos práticos/i);
    for (const name of MCP_TOOL_NAMES) {
      expect(instructions).toContain(name);
    }
    expect(payload.result.capabilities?.prompts).toBeTruthy();
  });

  it("initialize retorna serverInfo do Zapiro e omite ícones quando a origem não é HTTPS", async () => {
    const cookie = await login("server-info@example.com");
    const token = await oauthToken(cookie);
    const response = await mcp(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "teste", version: "1.0.0" },
    });
    expect(response.status).toBe(200);
    const payload = parseMcp(response.text);
    expect(payload.result.serverInfo).toEqual({
      name: "zapiro",
      title: "Zapiro",
      version: "0.1.0",
      description: "Conector pessoal de WhatsApp para assistentes de IA.",
      websiteUrl: "https://zapiro.app",
    });
  });

  it("mcpServerInfo anuncia ícones HTTPS na origem informada, com PNG antes do SVG", async () => {
    for (const origin of ["https://zapiro.app", "https://legacy.example.com"]) {
      const info = mcpServerInfo(origin + "/");
      expect(info.name).toBe("zapiro");
      expect(info.title).toBe("Zapiro");
      expect(info.websiteUrl).toBe("https://zapiro.app");
      expect(info.icons).toEqual([
        { src: origin + "/assets/logo-128.png", mimeType: "image/png", sizes: ["128x128"] },
        { src: origin + "/apple-touch-icon.png", mimeType: "image/png", sizes: ["180x180"] },
        { src: origin + "/favicon.png", mimeType: "image/png", sizes: ["64x64"] },
        { src: origin + "/favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
      ]);
      expect(info.icons?.[0]?.mimeType).toBe("image/png");
    }
    expect(mcpServerInfo("http://127.0.0.1:3000").icons).toBeUndefined();
    expect(mcpServerInfo().icons).toBeUndefined();

    for (const icon of mcpServerInfo("https://zapiro.app").icons ?? []) {
      const iconResponse = await fetch(ctx.base + new URL(icon.src).pathname);
      expect(iconResponse.status).toBe(200);
      expect(iconResponse.headers.get("content-type")).toBe(icon.mimeType);
    }
  });

  it("prompts/list traz os 3 prompts, prompts/get inclui o assunto e tools/list mantém exatamente 10 ferramentas", async () => {
    const cookie = await login("prompts@example.com");
    const token = await oauthToken(cookie);

    const listed = parseMcp((await mcp(token, "prompts/list")).text);
    const prompts = listed.result.prompts as Array<{ name: string; title?: string; description?: string }>;
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual([
      "buscar_combinado",
      "primeiros_passos",
      "resumo_hoje",
    ]);
    for (const prompt of prompts) {
      expect(prompt.title).toBeTruthy();
      expect(prompt.description).toBeTruthy();
    }

    const got = parseMcp((await mcp(token, "prompts/get", {
      name: "buscar_combinado",
      arguments: { assunto: "endereço do dentista" },
    })).text);
    const messageText = (got.result.messages as Array<{ content: { text: string } }>)
      .map((message) => message.content.text)
      .join("\n");
    expect(messageText).toContain("endereço do dentista");

    const tools = parseMcp((await mcp(token, "tools/list")).text);
    const names = (tools.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
    expect(names).toEqual([...MCP_TOOL_NAMES].sort());
    expect(tools.result.tools).toHaveLength(10);
  });
});

describe("Contatos: barra de seleção, legenda e orientação", () => {
  it("move a legenda para logo abaixo da barra de seleção e inclui a orientação escondida por padrão", async () => {
    const user = await seedConnected("selecao@example.com");
    await ctx.store.upsertChat(user.id, { jid: "5511911110001@s.whatsapp.net", name: "Contato 1", isGroup: false });
    const cookie = await login("selecao@example.com");
    for (const tab of ["conversas", "grupos"]) {
      const html = await (await fetch(`${ctx.base}/?tab=${tab}`, { headers: { cookie } })).text();
      const bar = html.indexOf('id="bulk-bar"');
      const legend = html.indexOf('aria-label="Legenda das permissões"');
      const hint = html.indexOf('id="chat-selection-action-hint"');
      const head = html.indexOf('class="wa-sidebar-head"');
      const list = html.indexOf('id="chat-list"');
      expect(bar).toBeGreaterThan(-1);
      expect(legend).toBeGreaterThan(bar);
      expect(legend).toBeLessThan(head);
      expect(hint).toBeGreaterThan(legend);
      expect(hint).toBeLessThan(head);
      expect(list).toBeGreaterThan(head);
      expect(html).toMatch(/<p class="chat-selection-action-hint" id="chat-selection-action-hint" hidden>Escolha a permissão nos 3 botões acima.<\/p>/);
      expect(html).toContain('class="bulk-icon-btn bulk-action-read" data-bulk-action="read"');
    }
  });

  it("dá aos 3 botões de permissão a mesma aparência de botão, mantendo as cores de cada permissão", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    const shared = css.match(/\.bulk-bar \.bulk-icon-btn\.bulk-action-block,\s*\.bulk-bar \.bulk-icon-btn\.bulk-action-read,\s*\.bulk-bar \.bulk-icon-btn\.bulk-action-reply\s*\{[^}]*\}/)?.[0] ?? "";
    expect(shared).toMatch(/border:\s*1px solid/);
    expect(shared).toMatch(/border-radius:\s*10px/);
    expect(css).toMatch(/\.bulk-bar \.bulk-icon-btn\.bulk-action-read\s*\{[^}]*color:\s*#1d4ed8/s);
    expect(css).toMatch(/\.bulk-bar \.bulk-icon-btn\.bulk-action-block\s*\{[^}]*color:\s*#b91c1c/s);
    expect(css).toMatch(/\.bulk-bar \.bulk-icon-btn\.bulk-action-reply\s*\{[^}]*border-color:\s*#6ee7b7/s);
    const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(js).toMatch(/actionHint\.hidden = count === 0/);
  });
});
