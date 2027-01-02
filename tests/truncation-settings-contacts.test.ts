import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("Truncamento, zona de risco e aba Contatos", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;
  const cfg = testConfig();

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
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

  async function seedAccount(email: string, phone = "5511988887777") {
    const user = await store.ensureUser(email);
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [
        user.id,
        store.phoneHash(phone),
        encryptText(cfg.messageEncryptionKey, phone),
        "w1",
        encryptText(cfg.messageEncryptionKey, "tok-1"),
        sha256Hex("sec-1"),
      ],
    );
    return user;
  }

  function login(email: string): string {
    return testAuthCookie(email);
  }

  it("mantém no CSS final as regras que permitem truncar o nome e alinhar horário/ícone", () => {
    const css = readFileSync(join(ROOT, "public/styles.css"), "utf8");
    const tail = css.slice(css.indexOf("Truncamento dos nomes na lista de chats/grupos"));

    expect(tail).not.toBe("");
    expect(tail).toMatch(/\.chat-meta\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    expect(tail).toMatch(/\.chat-item,\s*\.chat-row,\s*\.chat-meta,\s*\.chat-top-row,\s*\.chat-sub-row\s*\{[^}]*min-width:\s*0/s);
    expect(tail).toMatch(/\.chat-name\s*\{[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/s);
    expect(tail).toMatch(/\.chat-time\s*\{[^}]*flex:\s*0\s+0\s+auto/s);
    expect(tail).toMatch(/\.perm-icon\s*\{[^}]*flex-shrink:\s*0/s);
  });

  it("mostra a zona de risco com o form de /wipe dentro do modal de configurações", async () => {
    await seedAccount("settings@example.com");
    const cookie = login("settings@example.com");
    const html = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();

    const modalStart = html.indexOf('id="settings-modal"');
    const modalEnd = html.indexOf('id="confirm-modal"');
    expect(modalStart).toBeGreaterThan(-1);
    expect(modalEnd).toBeGreaterThan(modalStart);
    const modal = html.slice(modalStart, modalEnd);

    expect(modal).toContain('aria-labelledby="settings-account-title"');
    expect(modal).toContain("Conta e conexão");
    expect(modal).toContain("Zona de risco");
    expect(modal).toContain("Desconecta seu WhatsApp do Zapiro, revoga os agentes e apaga chats, mensagens e registros.");
    expect(modal).toContain('action="/wipe"');
    expect(modal).toContain('data-confirm-title="Desconectar e apagar tudo agora?"');
    expect(modal).toContain("Desconectar e apagar tudo");
    expect(modal).toContain("btn btn-danger");
  });

  it("POST /wipe desconecta, apaga conta e chats e mantém a rota funcional", async () => {
    const user = await seedAccount("wipe@example.com");
    await store.upsertChat(user.id, {
      jid: "5511912345678@s.whatsapp.net",
      name: "Contato para apagar",
      isGroup: false,
      at: new Date(),
    });
    const cookie = login("wipe@example.com");

    const res = await fetch(`${base}/wipe`, {
      method: "POST",
      headers: { cookie, origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
      body: "",
      redirect: "manual",
    });

    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("notice=wiped");
    const afterWipe = await fetch(base + (location.startsWith("/") ? location : `/${location}`), { headers: { cookie } });
    expect(afterWipe.status).toBe(200);
    const afterWipeHtml = await afterWipe.text();
    expect(afterWipeHtml).toContain("WhatsApp desconectado e todos os dados locais foram apagados.");
    expect(afterWipeHtml).toMatch(/role="status"[^>]*>[\s\S]*?WhatsApp desconectado e todos os dados locais foram apagados\./);
    expect(await store.getAccount(user.id)).toBeNull();
    expect(await store.listRecentChats(user.id)).toEqual([]);
    expect(wuz.loggedOut).toBe(true);
  });

  it("renomeia a aba para Contatos sem mudar a rota e usa contatos no progresso", async () => {
    const user = await seedAccount("contatos@example.com");
    await store.upsertChat(user.id, {
      jid: "5511912345678@s.whatsapp.net",
      name: "Contato Teste",
      isGroup: false,
      at: new Date(),
    });
    const cookie = login("contatos@example.com");

    const res = await fetch(`${base}/?tab=conversas`, { headers: { cookie } });
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("<span>Contatos</span>");
    expect(html).not.toContain(">Conversas<");
    expect(html).toContain("Mostrando 1 de 1 contatos");
    expect(html).toContain('aria-label="Lista de contatos"');
    expect(html).toContain("Buscar contato");
    expect(html).toContain("Contatos e Permissões");
  });

  it("cria conta nova via Clerk em except_blocked e mostra o card padrão como Ativo", async () => {
    const email = "novo-clerk@example.com";
    const user = await store.linkClerkUser(email, `user_test_${email}`);
    expect(user.permission_mode).toBe("except_blocked");
    await seedAccount(email);

    const cookie = login(email);
    const html = await (await fetch(`${base}/?tab=privacidade`, { headers: { cookie } })).text();
    const cardIndex = html.indexOf("Tudo, exceto bloqueados");
    expect(cardIndex).toBeGreaterThan(-1);
    const card = html.slice(cardIndex, cardIndex + 320);

    expect(card).toContain("Ativo");
    expect(html).toContain("Conversas e grupos novos em só leitura; você pode bloquear ou liberar o envio quando quiser.");
  });

  it("mantém allowlist quando o usuário escolhe explicitamente", async () => {
    const email = "allowlist-manual@example.com";
    const user = await store.linkClerkUser(email, `user_test_${email}`);
    await store.setPermissionMode(user.id, "allowlist");
    expect((await store.getUser(user.id))?.permission_mode).toBe("allowlist");
    await seedAccount(email);

    const cookie = login(email);
    const html = await (await fetch(`${base}/?tab=privacidade`, { headers: { cookie } })).text();
    const cardIndex = html.indexOf("Só o que eu liberar");
    expect(cardIndex).toBeGreaterThan(-1);
    expect(html.slice(cardIndex, cardIndex + 320)).toContain("Ativo");
  });

  it("mostra orientação e legenda de permissões na lista de Contatos e Grupos", async () => {
    const user = await seedAccount("legenda@example.com");
    await store.upsertChat(user.id, { jid: "5511912345678@s.whatsapp.net", name: "Contato Legenda", isGroup: false, at: new Date() });
    await store.upsertChat(user.id, { jid: "120363000000000010@g.us", name: "Grupo Legenda", isGroup: true, at: new Date() });
    const cookie = login("legenda@example.com");

    const contacts = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();
    expect(contacts).toContain("Toque em um ou mais contatos para mudar a permissão do agente.");
    expect(contacts).toContain('aria-label="Legenda das permissões"');
    expect(contacts).toContain("perm-icon-reply");
    expect(contacts).toContain("perm-icon-read");
    expect(contacts).toContain("perm-icon-blocked");
    expect(contacts).toContain("Com envio");
    expect(contacts).toContain("Só leitura");
    expect(contacts).toContain("Bloqueado");

    const groups = await (await fetch(`${base}/?tab=grupos`, { headers: { cookie } })).text();
    expect(groups).toContain("Toque em um ou mais grupos para mudar a permissão do agente.");
    expect(groups).toContain('aria-label="Legenda das permissões"');
  });

  it("esconde a orientação de seleção quando há itens selecionados", () => {
    const css = readFileSync(join(ROOT, "public/styles.css"), "utf8");
    expect(css).toMatch(/\.wa-shell\.has-selection\s+\.chat-select-hint\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(/\.perm-legend\s+\.perm-icon\s*\{[^}]*margin-left:\s*0/s);
  });

  it("unifica o ícone de bloqueado (círculo cortado) em Contatos, Grupos, legenda, barra em lote e cliente", async () => {
    const email = "icones@example.com";
    const user = await seedAccount(email);
    await store.upsertChat(user.id, { jid: "5511912345678@s.whatsapp.net", name: "Contato Bloqueado", isGroup: false, at: new Date() });
    await store.setChatPermission(user.id, "5511912345678@s.whatsapp.net", "blocked");
    await store.upsertChat(user.id, { jid: "5511955554444@s.whatsapp.net", name: "Contato Leitura", isGroup: false, at: new Date() });
    await store.setChatPermission(user.id, "5511955554444@s.whatsapp.net", "read");
    await store.upsertChat(user.id, { jid: "120363000000000009@g.us", name: "Grupo Bloqueado", isGroup: true, at: new Date() });
    await store.setChatPermission(user.id, "120363000000000009@g.us", "blocked");
    // Mesmo no modo "Só o que eu liberar" não pode aparecer olho cortado.
    await store.setPermissionMode(user.id, "allowlist");
    const cookie = login(email);
    const banPath = 'd="m4.9 4.9 14.2 14.2"';

    for (const tab of ["conversas", "grupos"]) {
      const html = await (await fetch(`${base}/?tab=${tab}`, { headers: { cookie } })).text();
      expect(html).not.toContain("perm-icon-hidden");
      expect(html).not.toContain('aria-label="Oculto"');
      expect(html).not.toContain("M17.94 17.94"); // path exclusivo do olho cortado
      const blockedIcons = html.match(/<span class="perm-icon perm-icon-blocked"[^>]*>[\s\S]*?<\/span>/g) ?? [];
      expect(blockedIcons.length).toBeGreaterThanOrEqual(2); // item bloqueado + legenda
      for (const icon of blockedIcons) expect(icon).toContain(banPath);
      const bulkBlock = html.match(/<button[^>]*data-bulk-action="blocked"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
      expect(bulkBlock).toContain(banPath);
    }
    const contacts = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();
        const readItem = contacts.match(/<li[^>]*data-chat-label="Contato Leitura"[\s\S]*?<\/li>/)?.[0] ?? "";
    expect(readItem).toContain("perm-icon-read");
    expect(readItem).not.toContain("perm-icon-blocked");
    const blockedItem = contacts.match(/<li[^>]*data-chat-label="Contato Bloqueado"[\s\S]*?<\/li>/)?.[0] ?? "";
    expect(blockedItem).toContain("perm-icon-blocked");

    const js = readFileSync(join(ROOT, "public/app.js"), "utf8");
    expect(js).not.toContain("perm-icon-hidden");
    expect(js).not.toContain("PERM_SVGS.hidden");
    expect(js).not.toContain("M17.94 17.94");
    expect(js).toContain(banPath);
  });

  it("Esc na confirmação do wipe fecha só a confirmação, mantendo as configurações abertas", () => {
    const js = readFileSync(join(ROOT, "public/app.js"), "utf8");
    const handler = js.slice(js.indexOf('modal.addEventListener("keydown"'), js.indexOf('modalOk.addEventListener("click"'));
    expect(handler).toContain("event.stopPropagation()");
  });
});
