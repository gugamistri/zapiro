import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createClerkAuth, createTestAuth, testAuthCookie, type AuthGateway } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate } from "../src/db.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { clerkLogoutPage } from "../src/web.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

describe("página /logout/clerk volta sempre para a home", () => {
  const html = clerkLogoutPage({ publishableKey: "pk_test_exemplo", frontendApi: "clerk.example.test" });

  it("pede ao Clerk para redirecionar para / e nunca para /login", () => {
    expect(html).toContain('await window.Clerk.signOut({ redirectUrl: HOME });');
    expect(html).toContain('const HOME = "/";');
    expect(html).not.toContain("/login");
  });

  it("força location.replace('/') depois do signOut, mesmo quando o Clerk resolve sem navegar", () => {
    const signOutAt = html.indexOf("await window.Clerk.signOut(");
    const goHomeAt = html.indexOf("goHome();", signOutAt);
    expect(signOutAt).toBeGreaterThan(-1);
    expect(goHomeAt).toBeGreaterThan(signOutAt);
    expect(html).toContain("location.replace(HOME);");
    // O erro do Clerk também cai no goHome() final, sem ficar preso em "Encerrando a sessão…".
    expect(html).toMatch(/\} catch \{\s*\/\/[^\n]*\n\s*\}\s*goHome\(\);/);
  });

  it("tem timeout de segurança e evita redirecionar duas vezes", () => {
    const timeoutAt = html.indexOf("const fallback = setTimeout(goHome, 3000);");
    const loadAt = html.indexOf("await loadScript(");
    expect(timeoutAt).toBeGreaterThan(-1);
    expect(timeoutAt).toBeLessThan(loadAt);
    expect(html).toContain("if (redirected) return;");
    expect(html).toContain("clearTimeout(fallback);");
    expect(html).toContain('<noscript><p><a href="/">Voltar para o início</a></p></noscript>');
  });
});

async function startApp(auth: AuthGateway) {
  const db = await createPgliteDb();
  await migrate(db);
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("porta inválida");
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  const base = "http://127.0.0.1:" + port;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, new FakeWuzapi(), createTranscriber(config));
  const server = createServer(createApp({ config, store, auth }));
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await db.close();
  };
  return { base, close };
}

describe("rotas de logout", () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;

  beforeEach(async () => {
    ctx = await startApp(createTestAuth());
  });

  afterEach(async () => {
    await ctx.close();
  });

  it("POST /logout encerra a sessão de teste e redireciona para /", async () => {
    const res = await fetch(ctx.base + "/logout", {
      method: "POST",
      headers: { cookie: testAuthCookie("logout@example.com"), origin: new URL(ctx.base).origin },
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie") ?? "").toContain("wa_test_clerk=");
  });

  it("GET /logout/clerk entrega a página com no-store e destino /", async () => {
    const res = await fetch(ctx.base + "/logout/clerk", { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("redirectUrl: HOME");
    expect(html).not.toContain("/login");
  });
});

describe("logout sem Clerk configurado", () => {
  it("GET /logout/clerk redireciona para a home", async () => {
    const ctx = await startApp({ ...createTestAuth(), publishableKey: null, frontendApi: null });
    try {
      const res = await fetch(ctx.base + "/logout/clerk", { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
      expect(res.headers.get("cache-control")).toBe("no-store");
    } finally {
      await ctx.close();
    }
  });
});

describe("logout com Clerk real (cookies)", () => {
  it("POST /logout expira os cookies do Clerk na própria resposta", async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("porta inválida");
    const port = address.port;
    await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
    const base = "http://127.0.0.1:" + port;
    const config = loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: base,
      MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
      TRANSCRIBE_PROVIDER: "none",
      // Chaves falsas: o logout sem sessão não chama a API do Clerk.
      CLERK_PUBLISHABLE_KEY: "pk_test_" + Buffer.from("clerk.example.test$").toString("base64"),
      CLERK_SECRET_KEY: "clerk-secret-placeholder",
    });
    const store = new Store(db, config, new FakeWuzapi(), createTranscriber(config));
    const server = createServer(createApp({ config, store, auth: createClerkAuth(config) }));
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      const res = await fetch(base + "/logout", {
        method: "POST",
        headers: { cookie: "__session=abc; __client_uat=123; __client_uat_xyz=1; outro=1", origin: new URL(base).origin },
        redirect: "manual",
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/logout/clerk");
      const cleared = res.headers.getSetCookie();
      for (const name of ["__session", "__client_uat", "__client_uat_xyz"]) {
        expect(cleared.some((c) => c.startsWith(name + "=;") && /Expires=Thu, 01 Jan 1970/i.test(c))).toBe(true);
      }
      expect(cleared.some((c) => c.startsWith("outro="))).toBe(false);

      const page = await fetch(base + "/logout/clerk", { redirect: "manual" });
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      expect(html).toContain("redirectUrl: HOME");
      expect(html).not.toContain("/login");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await db.close();
    }
  });
});
