import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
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
  const store = new Store(db, config, wuz, createTranscriber(config));
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, server, base };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

describe("consentimento OAuth", () => {
  it("mostra uma tela curta com ações no topo e sem texto verboso", async () => {
    const registered = await fetch(`${ctx.base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Cursor",
        redirect_uris: ["http://localhost:9999/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as { client_id: string };

    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "http://localhost:9999/callback",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      state: "xyz",
      scope: "mcp whatsapp.read whatsapp.send",
      resource: `${ctx.base}/mcp`,
    }).toString();

    const response = await fetch(`${ctx.base}/oauth/authorize?${query}`, {
      headers: { cookie: testAuthCookie("consent@example.com") },
    });
    expect(response.status).toBe(200);
    const html = await response.text();

    // Identidade do cliente, título curto e conta.
    expect(html).toContain("Cursor");
    expect(html).toContain("Conectar agente ao Zapiro");
    expect(html).toContain("Conta:");
    expect(html).toContain("consent@example.com");

    // Ações e form preservados.
    expect(html).toContain('method="post"');
    expect(html).toContain('action="/oauth/authorize"');
    expect(html).toContain('name="query"');
    expect(html).toContain(query.replace(/&/g, "&amp;"));
    expect(html).toContain('name="decision" value="allow"');
    expect(html).toContain('name="decision" value="deny"');
    expect(html).toContain("Confirmar acesso");
    expect(html).toContain("Recusar");
    expect(html).toContain("O assistente também pode organizar tags das conversas e grupos");
    expect(html).toContain("tags nunca mudam permissões de acesso");
    expect(html).not.toMatch(/\bRAM\b/);

    // Texto verboso, cards e jargão removidos.
    for (const removed of [
      "Revisar permissões",
      "Conversas legíveis",
      "Conversas com envio",
      "PKCE",
      "OAuth 2.1",
      "O que este agente poderá fazer",
      "O que ele nunca poderá fazer",
    ]) {
      expect(html).not.toContain(removed);
    }

    // Ordem no card: badge do cliente, título, conta, Confirmar acesso, Recusar, nota.
    const card = html.slice(html.indexOf('<article class="oauth-card">'), html.indexOf("</article>"));
    const order = [
      'class="oauth-client-pill"',
      "Conectar agente ao Zapiro",
      "Conta:",
      'name="decision" value="allow"',
      'name="decision" value="deny"',
      "As permissões por contato continuam valendo",
    ].map((needle) => card.indexOf(needle));
    for (const [i, at] of order.entries()) {
      expect(at, `posição ${i} da ordem esperada`).toBeGreaterThan(i === 0 ? -1 : order[i - 1]!);
    }
  });

  it("escapa nome do cliente e e-mail no HTML", async () => {
    const registered = await fetch(`${ctx.base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: '<script>alert("x")</script>',
        redirect_uris: ["http://localhost:9999/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "http://localhost:9999/callback",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      state: "a&b",
    }).toString();

    const response = await fetch(`${ctx.base}/oauth/authorize?${query}`, {
      headers: { cookie: testAuthCookie('a&b<c>@example.com') },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).not.toContain("a&b<c>@example.com");
    expect(html).toContain("a&amp;b&lt;c&gt;@example.com");
    expect(html).toContain(`name="query" value="${query.replace(/&/g, "&amp;")}"`);
  });
});
