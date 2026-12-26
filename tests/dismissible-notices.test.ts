import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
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
  config: AppConfig;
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
  const base = "http://127.0.0.1:" + port;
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
  ctx = { db, store, wuz, server, base, config };
});

afterEach(async () => {
  ctx.server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

const get = async (path: string, email?: string) =>
  (await fetch(ctx.base + path, { headers: email ? { cookie: testAuthCookie(email) } : {} })).text();

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.config, user.id, "5511999999999");
  ctx.wuz.loggedIn = true;
  ctx.wuz.connected = true;
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  await ctx.store.upsertChat(user.id, { jid: "5511911110001@s.whatsapp.net", name: "Contato 1", isGroup: false });
  await ctx.store.upsertChat(user.id, { jid: "120363000000000001@g.us", name: "Grupo 1", isGroup: true });
  return user;
}

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("Avisos fecháveis do painel (legenda de permissões e CTA do assistente)", () => {
  for (const [tab, path] of [["Contatos", "/?tab=conversas"], ["Grupos", "/?tab=grupos"]] as const) {
    it("renderiza os dois avisos com botão de fechar acessível em " + tab, async () => {
      const email = "fechar-" + tab.toLowerCase() + "@example.com";
      await seedConnected(email);
      const html = await get(path, email);

      const help = html.slice(html.indexOf('<div class="chat-select-help"'), html.indexOf('id="chat-sync-banner"'));
      expect(help).toContain('data-dismissible="permissionsIntro"');
      expect(help).toMatch(/<button type="button" class="notice-close" data-dismiss-notice="permissionsIntro" aria-label="Fechar aviso"/);
      expect(help).toContain("Conversas e grupos começam em só leitura; você pode bloquear ou liberar o envio quando quiser.");
      expect(help).toContain("perm-legend");
      expect(help).toContain('id="chat-selection-action-hint"');

      const cta = html.slice(html.indexOf('<div class="next-step-banner-wrap"'), html.indexOf('<div class="wa-sidebar-head"'));
      expect(cta).toContain('data-dismissible="connectAssistantCta"');
      expect(cta).toMatch(/<a class="next-step-banner" href="\/\?tab=agentes">[\s\S]*Tudo certo com as permissões\?[\s\S]*Conectar assistente/);
      expect(cta).toMatch(/<button type="button" class="notice-close" data-dismiss-notice="connectAssistantCta" aria-label="Fechar aviso"/);
      // O botão de fechar fica fora do link para não navegar ao fechar.
      expect(cta.indexOf("</a>")).toBeLessThan(cta.indexOf('data-dismiss-notice="connectAssistantCta"'));
    });
  }

  it("aplica o estado fechado antes da primeira pintura, lendo o localStorage com segurança", async () => {
    await seedConnected("head@example.com");
    const html = await get("/?tab=conversas", "head@example.com");
    const head = html.slice(0, html.indexOf("</head>"));
    expect(head).toContain('localStorage.getItem("zapiro.dismissed." + keys[i])');
    expect(head).toContain('"permissionsIntro", "connectAssistantCta"');
    expect(head).toMatch(/try \{[\s\S]*localStorage[\s\S]*\} catch/);
    expect(head.indexOf("zapiro.dismissed.")).toBeLessThan(head.indexOf("styles.css"));
    // Roda o script do <head> sobre um localStorage simulado.
    const script = [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("zapiro.dismissed."));
    expect(script).toBeTruthy();
    const attrs = new Set<string>();
    const run = (store: Record<string, string> | null) => {
      attrs.clear();
      const localStorage = {
        getItem(k: string) {
          if (!store) throw new Error("blocked");
          return store[k] ?? null;
        },
      };
      const document = { documentElement: { setAttribute: (n: string) => attrs.add(n) } };
      new Function("localStorage", "document", script as string)(localStorage, document);
      return [...attrs].sort();
    };
    expect(run({})).toEqual([]);
    expect(run({ "zapiro.dismissed.permissionsIntro": "1" })).toEqual(["data-dismissed-permissions-intro"]);
    expect(run({ "zapiro.dismissed.connectAssistantCta": "1", "zapiro.dismissed.permissionsIntro": "1" }))
      .toEqual(["data-dismissed-connect-assistant-cta", "data-dismissed-permissions-intro"]);
    expect(run(null)).toEqual([]);
  });

  it("grava cada aviso de forma independente no app.js, com try/catch", () => {
    const js = read("../public/app.js");
    const block = js.slice(js.indexOf("Avisos fecháveis do painel"));
    expect(block).toContain('"zapiro.dismissed." + key');
    expect(block).toContain("[data-dismiss-notice]");
    expect(block).toMatch(/try \{\s*window.localStorage\.setItem\(storageKey\(key\), "1"\);\s*\} catch/);
    expect(block).toContain('closest("[data-dismiss-notice]")');
  });

  it("esconde os avisos fechados no CSS com alvo de toque adequado no botão", () => {
    const css = read("../public/styles.css");
    const tail = css.slice(css.indexOf("Avisos fecháveis do painel"));
    expect(tail).toMatch(/\.notice-close \{[^}]*width: 36px;[^}]*height: 36px;/);
    expect(tail).toContain("html[data-dismissed-permissions-intro] .wa-shell:not(.has-selection) .chat-select-help[data-dismissible]");
    expect(tail).toContain("html[data-dismissed-connect-assistant-cta] .next-step-banner-wrap");
  });
});
