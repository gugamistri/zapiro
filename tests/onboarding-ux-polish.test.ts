import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { loginPage, signupPage } from "../src/web.js";
import { landingPage } from "../src/views/public.js";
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
  ctx = { db, store, wuz, server, base, config };
});

afterEach(async () => {
  ctx.server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

const login = (email: string) => testAuthCookie(email);
const get = async (path: string, email?: string) =>
  (await fetch(`${ctx.base}${path}`, { headers: email ? { cookie: login(email) } : {} })).text();

async function seedPairing(email: string) {
  const user = await ctx.store.ensureUser(email);
  await ctx.db.query(
    "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'pairing')",
    [user.id, null, null, "w1", encryptText(ctx.config.messageEncryptionKey, "tok"), sha256Hex("sec")],
  );
  return user;
}

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.config, user.id, "5511999999999");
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

const ALWAYS_ON = ["Grok Bot (SpaceX.ai)", "Dots (OpenAI)", "Duet (Anthropic)", "Muse (Meta)"];

describe("landing: CTAs para /signup e assistentes always-on", () => {
  it("leva os CTAs de novo usuário para /signup e mantém Entrar em /login", async () => {
    const html = await get("/");
    expect(html).toMatch(/<a class="btn btn-on-dark" href="\/signup">Conectar meu WhatsApp<\/a>/);
    expect(html).toMatch(/<a class="btn btn-on-dark" href="\/signup">Começar grátis<\/a>/);
    expect(html).toMatch(/<a class="btn mobile-cta-primary" href="\/signup">Criar conta grátis<\/a>/);
    expect(html).toMatch(/<a class="btn mobile-cta-secondary" href="\/login">Entrar<\/a>/);
    expect(html).not.toMatch(/href="\/login">(Conectar meu WhatsApp|Começar grátis|Criar conta grátis)/);
  });

  it("mantém o painel como destino quando já está logado", () => {
    const html = landingPage(ctx.config, true);
    expect(html).toContain('href="/">Abrir meu painel');
    expect(html).toContain('href="/">Ir para o painel');
    expect(html).not.toContain("Criar conta grátis");
  });

  it("cita os 4 assistentes always-on com a empresa e fala em link mágico e código de 8 dígitos ou QR code", async () => {
    const html = await get("/");
    const text = visibleText(html);
    for (const name of ALWAYS_ON) expect(text).toContain(name);
    expect(html.match(/class="assistant-company"/g)?.length).toBe(4);
    expect(text).toContain("always-on");
    expect(text).not.toContain("ChatGPT");
    expect(text).toContain("Sem senha. É só usar o link mágico que chega no seu e-mail.");
    expect(text).toContain("código de 8 dígitos ou QR code");
    expect(text).not.toContain("lendo o QR code");
    expect(text).not.toContain("Leia o QR code");
    expect(html).toMatch(/<meta name="description" content="[^"]*WhatsApp[^"]*"/);
  });
});

describe("autenticação: sem logo e título duplicados fora do card do Clerk", () => {
  const clerk = { next: "/", publishableKey: "pk_test_exemplo", frontendApi: "clerk.example.test" };

  it("remove o cabeçalho externo e mantém o widget, o link alternativo e a volta ao início", () => {
    for (const html of [signupPage(clerk), loginPage(clerk)]) {
      expect(html).not.toContain('class="auth-brand"');
      expect(html).not.toContain('class="auth-header"');
      expect(html).toContain('class="clerk-mount"');
      expect(html).toContain('class="auth-switch"');
      expect(html).toContain('href="/">← Voltar para o início</a>');
      expect(html).toMatch(/<h1 class="sr-only">(Criar conta|Entrar)<\/h1>/);
      // O rodapé do próprio Clerk continua oculto, então o link alternativo da página não duplica.
      expect(html).toMatch(/footerAction__sign(Up|In): \{ display: "none" \}/);
    }
    expect(signupPage({ ...clerk, notice: "Sessão expirada" })).toContain('<p class="notice">Sessão expirada</p>');
  });

  it("mantém a página de fallback quando o Clerk não está configurado", () => {
    const html = signupPage({ next: "/", publishableKey: null, frontendApi: null });
    expect(html).toContain("CLERK_PUBLISHABLE_KEY");
  });
});

describe("pareamento: número e código de 8 dígitos", () => {
  it("mostra a etapa 1, a dica do aceite e nenhuma instrução prematura do WhatsApp", async () => {
    await seedPairing("etapa1@example.com");
    const html = await get("/?method=phone", "etapa1@example.com");
    expect(html).toContain("Passo 1 de 2 · Conecte seu WhatsApp");
    expect(html).not.toContain("Aguardando conexão");
    expect(html).not.toContain("leitor de QR Code");
    expect(html).toMatch(/<p class="pair-accept-hint" id="pair-accept-hint-phone" data-pair-accept-hint>Marque o aceite dos termos acima para liberar o código\.<\/p>/);
    expect(html).toMatch(/data-pair-accept>(?!.*checked)/);
    expect(html).not.toContain("data-pair-accept checked");
  });

  it("mostra a etapa 2 com o código ativo, passo a passo aberto, Copiar código e aceite já marcado", async () => {
    const user = await seedPairing("etapa2@example.com");
    await ctx.db.query("UPDATE wa_accounts SET pairing_code = 'WXYZ-9876' WHERE user_id = $1", [user.id]);
    const html = await get("/?method=phone", "etapa2@example.com");
    expect(html).toContain("Passo 2 de 2 · Confirme no WhatsApp");
    const steps = html.slice(html.indexOf('class="pair-steps pair-code-steps"'), html.indexOf("Ver demonstração"));
    expect(steps.length).toBeGreaterThan(0);
    const order = [
      "Toque em <strong>Copiar código</strong>.",
      "Abra o <strong>WhatsApp</strong> → <strong>Dispositivos conectados</strong> → <strong>Conectar dispositivo</strong> → <strong>Conectar com número de telefone</strong>.",
      "Cole o código e volte para esta tela — a conexão confirma sozinha.",
    ].map((step) => steps.indexOf(step));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Passo a passo aberto: não fica dentro de <details>.
    expect(html.slice(0, html.indexOf('class="pair-steps pair-code-steps"')).lastIndexOf("<details")).toBeLessThanOrEqual(
      html.slice(0, html.indexOf('class="pair-steps pair-code-steps"')).lastIndexOf("</details>"),
    );
    expect(html).toContain('<summary>Ver demonstração</summary>');
    expect(html).not.toContain("pair-open-whatsapp");
    expect(html).not.toContain("https://wa.me/");
    expect(html).not.toContain("Abrir WhatsApp");
    expect(html).toContain("Copiar código");
    expect(html.match(/data-pair-accept checked/g)?.length).toBe(2);
    expect(html).toMatch(/data-pair-submit aria-describedby="pair-accept-hint-phone">\s*<svg/);
    expect(html).toMatch(/data-pair-accept-hint hidden/);
    expect(html).not.toContain("leitor de QR Code");
  });

  it("continua exigindo o aceite no servidor e não restaura o aceite depois desse erro", async () => {
    await seedPairing("sem-aceite-ux@example.com");
    const res = await fetch(`${ctx.base}/pair/phone`, {
      method: "POST",
      headers: {
        cookie: login("sem-aceite-ux@example.com"),
        origin: new URL(ctx.base).origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ phone: "11999999999", country_code: "55" }),
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("data-pair-accept-error");
    expect(html).not.toContain("data-pair-accept checked");
  });

  it("lembra o aceite só na aba e alterna a dica do botão desabilitado", () => {
    const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(js).toContain('const PAIR_ACCEPT_KEY = "zapiro.pairAccept"');
    expect(js).toContain("[data-pair-accept-hint]");
    expect(js).toContain("hint.hidden = accepted");
    expect(js).toContain("[data-pair-accept-error]");
  });
});

describe("Contatos: barra de seleção, próximo passo e estado vazio", () => {
  it("mostra rótulos nos 3 botões, a linha de padrões e o atalho para conectar o assistente", async () => {
    const user = await seedConnected("contatos-ux@example.com");
    await ctx.store.upsertChat(user.id, { jid: "5511911110001@s.whatsapp.net", name: "Contato 1", isGroup: false });
    const html = await get("/?tab=conversas", "contatos-ux@example.com");
    expect(html).toContain('<span class="bulk-action-label">Bloquear</span>');
    expect(html).toContain('<span class="bulk-action-label">Só ler</span>');
    expect(html).toContain('<span class="bulk-action-label">Enviar</span>');
    expect(html).toContain('aria-label="Bloquear"');
    expect(html).toContain('aria-label="Só ler (só leitura)"');
    expect(html).toContain('aria-label="Ler e enviar"');
    expect(html).toContain("Conversas e grupos começam em só leitura; você pode bloquear ou liberar o envio quando quiser.");
    expect(html).toMatch(/<a class="next-step-banner" href="\/\?tab=agentes">[\s\S]*Conectar assistente/);
  });

  it("usa fundo branco nos 3 botões de permissão", () => {
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    const tail = css.slice(css.indexOf("Onboarding UX"));
    expect(tail).toMatch(/\.bulk-bar \.bulk-icon-btn\.bulk-action-reply,\s*\.bulk-bar \.bulk-icon-btn\.bulk-action-reply:hover \{\s*background: #fff;/);
    // Nenhuma regra posterior volta a pintar o botão de enviar de verde.
    const after = css.slice(css.lastIndexOf(".bulk-bar .bulk-icon-btn.bulk-action-reply,"));
    expect(after).not.toMatch(/background:\s*#(d1fae5|a7f3d0)/);
  });

  it("explica no estado vazio que as conversas estão sendo importadas", async () => {
    await seedConnected("vazio-ux@example.com");
    const contacts = await get("/?tab=conversas", "vazio-ux@example.com");
    const groups = await get("/?tab=grupos", "vazio-ux@example.com");
    expect(contacts).toContain("Importando suas conversas — elas aparecem aqui em instantes.");
    expect(groups).toContain("Importando seus grupos — eles aparecem aqui em instantes.");
    expect(contacts).not.toContain("Assim que mensagens chegarem");
    const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(js).toContain("Importando suas conversas — elas aparecem aqui em instantes.");
    expect(js).toContain("Nenhum contato encontrado");
  });
});

describe("Agentes: always-on, guia compacto, rodapé simples e plural correto", () => {
  it("alinha os assistentes, adiciona o guia e troca os nomes técnicos", async () => {
    await seedConnected("agentes-ux@example.com");
    const html = await get("/?tab=agentes", "agentes-ux@example.com");
    const text = visibleText(html);
    for (const name of ALWAYS_ON) expect(text).toContain(name);
    expect(text).not.toContain("ChatGPT");
    const guide = html.indexOf('class="connect-guide"');
    expect(guide).toBeGreaterThan(html.indexOf("Copiar prompt"));
    expect(guide).toBeLessThan(html.indexOf('class="mcp-address-row"'));
    expect(html).toContain("Como conectar");
    expect(text).toContain("configurações de conectores do assistente");
    expect(text).not.toMatch(/\bMCP\b/);
    expect(text).toContain(
      "exatamente 12 ações: listar tags, gerenciar tags, atribuir ou remover tags de conversas e grupos, listar conversas, ler, buscar, sincronizar histórico, ver ou transcrever mídia, enviar mensagens, enviar imagens ou PDF, preparar link para enviar arquivo e enviar feedback",
    );
    expect(text).toContain("Tags nunca mudam permissões");
    expect(text).toContain("permissões só podem ser alteradas aqui neste painel autenticado");
    expect(html).not.toMatch(/\bRAM\b/);
    for (const tool of [
      "list_tags",
      "manage_tags",
      "tag_chats",
      "list_chats",
      "get_messages",
      "search_messages",
      "send_message",
      "send_media",
      "prepare_media_upload",
      "sync_chat_history",
      "get_media",
      "send_feedback",
    ]) {
      expect(html).not.toContain(tool);
    }
    expect(html).toContain("Nenhum conectado");
    expect(html).not.toContain("ativo(s)");
  });

  it("pluraliza a contagem de agentes conectados", async () => {
    const user = await seedConnected("plural-ux@example.com");
    const addAgent = async (id: string) => {
      await ctx.db.query("INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, $2, $3)", [id, `Assistente ${id}`, "[]"]);
      await ctx.db.query(
        "INSERT INTO oauth_tokens (token_hash, client_id, user_id, resource, scope, expires_at) VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 day')",
        [sha256Hex(`tok-${id}`), id, user.id, `${ctx.base}/mcp`, "mcp"],
      );
    };
    await addAgent("a1");
    expect(await get("/?tab=agentes", "plural-ux@example.com")).toContain(">1 conectado<");
    await addAgent("a2");
    expect(await get("/?tab=agentes", "plural-ux@example.com")).toContain(">2 conectados<");
  });
});
