import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { composePhone, nationalPhonePart } from "../src/phone.js";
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

const ACCEPT_ERROR = "Marque a caixa de aceite dos Termos, da Privacidade e dos riscos para continuar.";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("Conexão simplificada e privacidade compacta", () => {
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

  async function seedPairing(email: string, phone: string | null = null) {
    const user = await store.ensureUser(email);
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'pairing')",
      [
        user.id,
        phone ? store.phoneHash(phone) : null,
        phone ? encryptText(cfg.messageEncryptionKey, phone) : null,
        "w1",
        encryptText(cfg.messageEncryptionKey, "tok-pair"),
        sha256Hex("sec-pair"),
      ],
    );
    return user;
  }

  async function seedConnected(email: string, phone: string | null = null) {
    const user = await store.ensureUser(email);
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [
        user.id,
        phone ? store.phoneHash(phone) : null,
        phone ? encryptText(cfg.messageEncryptionKey, phone) : null,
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

  function postForm(path: string, cookie: string, fields: Record<string, string>) {
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { cookie, origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
      redirect: "follow",
    });
  }

  it("mostra a conexão compacta: país +55 padrão, telefone separado, aceite com links e código de 8 dígitos", async () => {
    await seedPairing("pair@example.com");
    const cookie = login("pair@example.com");
    const html = await (await fetch(`${base}/?method=phone`, { headers: { cookie } })).text();

    expect(html).toContain("<h1>Conectar seu WhatsApp</h1>");
    // O cabeçalho de conexão não repete mais a conta nem a regra de 1 número.
    const headStart = html.indexOf('class="pair-head"');
    const head = html.slice(headStart, html.indexOf("</div>", headStart));
    expect(head).toContain("<h1>Conectar seu WhatsApp</h1>");
    expect(head).not.toContain("Conta");
    expect(head).not.toContain("1 número por e-mail");
    expect(html).not.toContain("1 número por e-mail");
    // O QR está disponível, mas o modo escolhido continua sendo o código de 8 dígitos.
    expect(html).toContain("Atualizar QR Code");
    expect(html).toContain("data:image/png;base64,aaa");
    const phoneSection = html.slice(html.indexOf('data-pair-panel="phone"'), html.indexOf('data-pair-panel="qr"'));
    expect(phoneSection).not.toContain('class="hidden"');
    expect(html).toMatch(/<section data-pair-panel="qr" class="hidden">/);

    // Seletor de país ao lado do campo, com Brasil +55 selecionado por padrão.
    expect(html).toContain('id="pair-country"');
    expect(html).toContain('name="country_code"');
    expect(html).toContain('aria-label="País (DDI)"');
    expect(html).toMatch(/<option value="55" selected>🇧🇷 \+55<\/option>/);
    expect(html).toContain("🇵🇹 +351");
    expect(html).toContain("🇺🇸 +1");

    // Campo nacional separado e sem DDI.
    expect(html).toContain('id="pair-phone"');
    expect(html).toContain('name="phone"');
    expect(html).toContain('inputmode="tel"');
    expect(html).toContain('autocomplete="tel-national"');
    expect(html).toContain('placeholder="(11) 99999-9999"');

    // Um aceite por formulário, com links para Termos, Privacidade e riscos, em nova aba.
    expect(html.match(/name="accept_risk"/g)?.length).toBe(2);
    expect(html).toContain('href="/termos" target="_blank" rel="noopener"');
    expect(html).toContain('href="/privacidade" target="_blank" rel="noopener"');
    expect(html).toContain('href="/termos#api-nao-oficial" target="_blank" rel="noopener"');

    // Os dois botões nascem desabilitados no HTML do servidor.
    const qrSection = html.slice(html.indexOf('data-pair-panel="qr"'), html.indexOf("pair-footnote"));
    expect(phoneSection).toMatch(/<button class="btn btn-primary" type="submit" data-pair-submit aria-describedby="pair-accept-hint-[a-z]*" disabled>/);
    expect(qrSection).toMatch(/<button class="btn btn-primary" type="submit" data-pair-submit aria-describedby="pair-accept-hint-[a-z]*" disabled>/);

    // Instruções enxutas em <details> e sem o callout grande de riscos no topo.
    expect(html).toContain("<summary>Como conectar?</summary>");
    expect(html).not.toContain("Transparência: uso de API não oficial");

    // GIFs de ajuda em cada modo, carregados sob demanda.
    expect(html).toMatch(/<img src="\/img\/como-conectar-codigo\.gif"[^>]*loading="lazy"/);

    // Sem instrução prematura do WhatsApp antes de o código existir; a dica do aceite fica junto do botão.
    expect(html).not.toContain('class="pair-hint"');
    expect(html).not.toContain("leitor de QR Code");
    const acceptHint = html.indexOf("data-pair-accept-hint");
    expect(acceptHint).toBeGreaterThan(html.indexOf("Gerar código de 8 dígitos"));
    expect(acceptHint).toBeLessThan(html.indexOf("<summary>Como conectar?</summary>"));
    expect(html).toContain("Marque o aceite dos termos acima para liberar o código.");
    expect(html).toMatch(/<img src="\/img\/como-conectar-qr\.gif"[^>]*loading="lazy"/);
    expect(html).toContain("Dispositivos conectados");

    // Sem indicador visual de status, mas com o polling silencioso preservado.
    expect(html).not.toContain("Verificando conexão");
    expect(html).not.toContain("Aguardando confirmação");
    expect(html).toContain('data-pairing-poll="/api/pairing/status"');
  });

  it("oculta o formulário de telefone enquanto o código de 8 dígitos está ativo", async () => {
    const user = await seedPairing("codigo-ativo@example.com", "5511988887777");
    await db.query("UPDATE wa_accounts SET pairing_code = 'ABCD-1234' WHERE user_id = $1", [user.id]);
    const cookie = login("codigo-ativo@example.com");
    const html = await (await fetch(`${base}/?method=phone`, { headers: { cookie } })).text();

    const phoneSection = html.slice(html.indexOf('data-pair-panel="phone"'), html.indexOf('data-pair-panel="qr"'));
    // O formulário (DDI + número + aceite + envio) fica oculto, mas segue no HTML.
    expect(phoneSection).toContain('data-pair-phone-form hidden');
    expect(phoneSection).toMatch(/class="pair-phone-form-wrap hidden"/);
    expect(phoneSection).toContain('id="pair-phone"');
    expect(phoneSection).toContain('name="accept_risk"');

    // Código, status ao vivo, contador e botão discreto para gerar outro código.
    expect(phoneSection).toContain('id="pair-code-value">ABCD-1234<');
    expect(phoneSection).toContain('id="pair-poll-dot"');
    expect(phoneSection).toContain("status-dot-warn");
    expect(phoneSection).toContain("Aguardando confirmação no WhatsApp…");
    expect(phoneSection).toContain('data-pair-code-timer="120"');
    expect(phoneSection).toContain("Código válido por ~2:00");
    expect(phoneSection).toContain("data-pair-show-form");
    // O passo a passo fica aberto junto do código, com o fluxo no mesmo celular.
    expect(phoneSection).not.toContain("leitor de QR Code");
    expect(phoneSection).toContain('class="pair-steps pair-code-steps"');
    expect(phoneSection).toContain("Toque em <strong>Copiar código</strong>.");
    expect(phoneSection).toContain("Cole o código e volte para esta tela — a conexão confirma sozinha.");
    expect(phoneSection).toContain("Copiar código");
    expect(phoneSection).not.toContain("pair-open-whatsapp");
    expect(phoneSection).not.toContain("https://wa.me/");

    // Polling sem cache no servidor.
    const status = await fetch(`${base}/api/pairing/status`, { headers: { cookie } });
    expect(status.headers.get("cache-control")).toBe("no-store");
  });

  it("serve os GIFs de ajuda da conexão como image/gif", async () => {
    for (const name of ["como-conectar-codigo.gif", "como-conectar-qr.gif"]) {
      const res = await fetch(`${base}/img/${name}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^image\/gif\b/);
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
  });

  it("abre no código em mobile e no QR em desktop, respeitando ?method=", async () => {
    await seedPairing("dispositivo@example.com");
    const cookie = login("dispositivo@example.com");
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
    const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Site/1 Safari/537.36";
    const get = (path: string, userAgent: string) =>
      fetch(`${base}${path}`, { headers: { cookie, "user-agent": userAgent } }).then((res) => res.text());

    const mobileHtml = await get("/", iphone);
    expect(mobileHtml).toMatch(/<section data-pair-panel="phone">/);
    expect(mobileHtml).toMatch(/<section data-pair-panel="qr" class="hidden">/);

    const desktopHtml = await get("/", desktop);
    expect(desktopHtml).toMatch(/<section data-pair-panel="qr">/);
    expect(desktopHtml).toMatch(/<section data-pair-panel="phone" class="hidden">/);

    const forcedPhone = await get("/?method=phone", desktop);
    expect(forcedPhone).toMatch(/<section data-pair-panel="phone">/);
    expect(forcedPhone).toMatch(/<section data-pair-panel="qr" class="hidden">/);

    const forcedQr = await get("/?method=qr", iphone);
    expect(forcedQr).toMatch(/<section data-pair-panel="qr">/);
    expect(forcedQr).toMatch(/<section data-pair-panel="phone" class="hidden">/);
  });

  it("mostra no campo só a parte nacional do número salvo e preserva o que foi digitado no erro", async () => {
    await seedPairing("nacional@example.com", "5511988880000");
    const cookie = login("nacional@example.com");
    const html = await (await fetch(`${base}/`, { headers: { cookie } })).text();
    const phoneSection = html.slice(html.indexOf('data-pair-panel="phone"'), html.indexOf('data-pair-panel="qr"'));

    // O seletor já mostra +55; o input não pode repetir o DDI.
    expect(html).toMatch(/<option value="55" selected>/);
    expect(phoneSection).toContain('value="11988880000"');
    expect(phoneSection).not.toContain('value="5511988880000"');

    // No erro do POST, o valor digitado é preservado exatamente como veio.
    const denied = await postForm("/pair/phone", cookie, {
      country_code: "55",
      phone: "5511988880000",
    });
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain('value="5511988880000"');
  });

  it("rejeita pareamento sem aceite e pareia ao aceitar, mantendo país e número no erro", async () => {
    const user = await store.ensureUser("sem-aceite@example.com");
    const cookie = login("sem-aceite@example.com");

    const phoneDenied = await postForm("/pair/phone", cookie, {
      country_code: "55",
      phone: "11 99999-9999",
    });
    expect(phoneDenied.status).toBe(400);
    const phoneDeniedHtml = await phoneDenied.text();
    expect(phoneDeniedHtml).toContain(ACCEPT_ERROR);
    expect(phoneDeniedHtml).toContain('value="11 99999-9999"');
    expect(phoneDeniedHtml).toMatch(/<option value="55" selected>/);
    expect(wuz.lastPairPhone).toBeNull();
    expect(await store.getAccount(user.id)).toBeNull();

    const qrDenied = await postForm("/pair/qr", cookie, {});
    expect(qrDenied.status).toBe(400);
    expect(await qrDenied.text()).toContain(ACCEPT_ERROR);
    expect(await store.getAccount(user.id)).toBeNull();
    expect(wuz.users.size).toBe(0);

    const phoneOk = await postForm("/pair/phone", cookie, {
      accept_risk: "1",
      country_code: "55",
      phone: "11 99999-9999",
    });
    expect(phoneOk.status).toBe(200);
    expect(wuz.lastPairPhone).toBe("5511999999999");
    expect(await store.getAccount(user.id)).not.toBeNull();

    const qrUser = await store.ensureUser("qr-ok@example.com");
    const qrOk = await postForm("/pair/qr", login("qr-ok@example.com"), { accept_risk: "on" });
    expect(qrOk.status).toBe(200);
    expect(wuz.connected).toBe(true);
    expect(await store.getAccount(qrUser.id)).not.toBeNull();
  });

  it("monta o número completo no servidor sem duplicar DDI", () => {
    expect(composePhone("55", "11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "(11) 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "+55 11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "0055 11 99999-9999")).toBe("5511999999999");
    expect(composePhone("55", "5511999999999")).toBe("5511999999999");
    expect(composePhone("55", "011 99999-9999")).toBe("5511999999999");
    expect(composePhone("351", "912 345 678")).toBe("351912345678");
    expect(composePhone("351", "+351 912 345 678")).toBe("351912345678");
    expect(composePhone("351", "351912345678")).toBe("351912345678");
    expect(composePhone("598", "99 123 456")).toBe("59899123456");
    expect(() => composePhone("55", "123")).toThrow(/Confira o número/);
    expect(() => composePhone("55", "")).toThrow(/número/);
    expect(nationalPhonePart("55", "5511988880000")).toBe("11988880000");
    expect(nationalPhonePart("55", "5511999999999")).toBe("11999999999");
    expect(nationalPhonePart("351", "351912345678")).toBe("912345678");
    expect(nationalPhonePart("55", "11988800000")).toBe("11988800000");
    expect(nationalPhonePart("55", "")).toBe("");
  });

  it("coloca as ações de exclusão antes do modo de leitura e da retenção", async () => {
    await seedConnected("privacidade@example.com", "5511988887777");
    const cookie = login("privacidade@example.com");
    const html = await (await fetch(`${base}/?tab=privacidade`, { headers: { cookie } })).text();

    const wipe = html.indexOf('action="/wipe"');
    const mode = html.indexOf("Modo padrão de leitura");
    const retention = html.indexOf("Retenção do cache");
    expect(wipe).toBeGreaterThan(-1);
    expect(mode).toBeGreaterThan(-1);
    expect(retention).toBeGreaterThan(-1);
    expect(wipe).toBeLessThan(mode);
    expect(wipe).toBeLessThan(retention);
    expect(html).toContain("Entenda os riscos da API não oficial");
    expect(html).not.toContain("Transparência: uso de API não oficial");
  });

  it("oferece 3, 5 e 7 dias no painel, aplica os valores e mantém inválido em 24h", async () => {
    const user = await seedConnected("semana@example.com", "5511988887777");
    const cookie = login("semana@example.com");
    const before = await (await fetch(`${base}/?tab=privacidade`, { headers: { cookie } })).text();
    expect(before).toContain('name="hours" value="72"');
    expect(before).toContain('name="hours" value="120"');
    expect(before).toContain('name="hours" value="168"');
    expect(before).toContain("3 dias");
    expect(before).toContain("5 dias");
    expect(before).toContain("7 dias");
    expect(before).toContain("Três dias de contexto.");
    expect(before).toContain("Quase uma semana.");
    expect(before).toContain("Quanto maior o prazo, mais conteúdo de mensagens fica retido na memória temporária");
    expect(before).not.toMatch(/\bRAM\b/);

    for (const [hours, label] of [[72, "3 dias"], [120, "5 dias"], [168, "7 dias"]] as const) {
      const redirect = await fetch(`${base}/settings/retention`, {
        method: "POST",
        headers: { cookie, origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ hours: String(hours) }),
        redirect: "manual",
      });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("location")).toBe("/?tab=privacidade&notice=retention_updated#privacy-retention");
      expect((await store.getUser(user.id))?.retention_hours).toBe(hours);
      const res = await fetch(`${base}/?tab=privacidade&notice=retention_updated`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const after = await res.text();
      expect(after).toContain("Prazo de retenção atualizado");
      expect(after).toContain(`Cache em memória: ${label}`);
      expect(after).not.toMatch(/\bRAM\b/);
      const retentionStart = after.indexOf('id="privacy-retention"');
      const retentionEnd = after.indexOf("</section>", retentionStart);
      const retentionSection = after.slice(retentionStart, retentionEnd);
      expect(retentionSection).toContain("Prazo de retenção atualizado");
      expect(retentionSection).toMatch(/role="status"[^>]*>[\s\S]*?Prazo de retenção atualizado/);
      expect(after).not.toContain("notice-banner");
    }

    const bad = await postForm("/settings/retention", cookie, { hours: "48" });
    expect(bad.status).toBe(200);
    expect((await store.getUser(user.id))?.retention_hours).toBe(24);
    expect(await bad.text()).toContain("Cache em memória: 24 horas");
  });

  it("mostra avisos inline com âncora em modo de leitura e limpeza de cache", async () => {
    await seedConnected("ancoras@example.com", "5511988887777");
    const cookie = login("ancoras@example.com");
    const modeRes = await fetch(`${base}/settings/mode`, {
      method: "POST",
      headers: { cookie, origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ mode: "allowlist" }),
      redirect: "manual",
    });
    expect(modeRes.status).toBe(302);
    expect(modeRes.headers.get("location")).toBe("/?tab=privacidade&notice=mode_updated#privacy-mode");
    const modeHtml = await (await fetch(`${base}/?tab=privacidade&notice=mode_updated`, { headers: { cookie } })).text();
    const modeStart = modeHtml.indexOf('id="privacy-mode"');
    const modeSection = modeHtml.slice(modeStart, modeHtml.indexOf("</section>", modeStart));
    expect(modeSection).toContain("Modo de acesso da conta atualizado.");
    expect(modeSection).toMatch(/role="status"[^>]*>[\s\S]*?Modo de acesso da conta atualizado\./);
    expect(modeHtml).not.toContain("notice-banner");

    const cacheRes = await fetch(`${base}/settings/cache/clear`, {
      method: "POST",
      headers: { cookie, origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
      body: "",
      redirect: "manual",
    });
    expect(cacheRes.status).toBe(302);
    expect(cacheRes.headers.get("location")).toBe("/?tab=privacidade&notice=cache_cleared#privacy-control");
    const cacheHtml = await (await fetch(`${base}/?tab=privacidade&notice=cache_cleared`, { headers: { cookie } })).text();
    const cacheStart = cacheHtml.indexOf('id="privacy-control"');
    const cacheSection = cacheHtml.slice(cacheStart, cacheHtml.indexOf("</section>", cacheStart));
    expect(cacheSection).toContain("Conteúdo das mensagens em cache apagado agora.");
    expect(cacheSection).toMatch(/role="status"[^>]*>[\s\S]*?Conteúdo das mensagens em cache apagado agora\./);
    expect(cacheHtml).not.toContain("notice-banner");
  });

  it("POST anônimo das ações da Privacidade volta à seção certa sem alterar dados", async () => {
    const user = await seedConnected("renovacao@example.com", "5511988887777");
    const jid = "5511922222222@s.whatsapp.net";
    await store.upsertChat(user.id, { jid, name: "Bob", isGroup: false });
    await store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "renovacao-live",
        Chat: jid,
        Sender: jid,
        PushName: "Bob",
        Timestamp: new Date().toISOString(),
        IsGroup: false,
      },
      Message: { conversation: "mensagem em cache" },
    });
    await store.setPermissionMode(user.id, "allowlist");
    await store.setRetention(user.id, 72);
    const summaryBefore = await store.getPrivacySummary(user.id, { includeMessageCache: true });
    expect(summaryBefore.cachedMessages).toBeGreaterThan(0);

    const renewalText = "A ação não foi realizada porque a sessão precisou ser renovada. Tente novamente.";
    const cases: Array<{
      path: string;
      fields: Record<string, string>;
      notice: string;
      section: string;
      next: string;
    }> = [
      {
        path: "/settings/mode",
        fields: { mode: "except_blocked" },
        notice: "mode_session_renewed",
        section: "privacy-mode",
        next: "/?tab=privacidade&notice=mode_session_renewed#privacy-mode",
      },
      {
        path: "/settings/retention",
        fields: { hours: "1" },
        notice: "retention_session_renewed",
        section: "privacy-retention",
        next: "/?tab=privacidade&notice=retention_session_renewed#privacy-retention",
      },
      {
        path: "/settings/sync-history",
        fields: {},
        notice: "sync_history_session_renewed",
        section: "sync-history",
        next: "/?tab=privacidade&notice=sync_history_session_renewed#sync-history",
      },
      {
        path: "/settings/cache/clear",
        fields: {},
        notice: "cache_session_renewed",
        section: "privacy-control",
        next: "/?tab=privacidade&notice=cache_session_renewed#privacy-control",
      },
      {
        path: "/wipe",
        fields: {},
        notice: "wipe_session_renewed",
        section: "privacy-control",
        next: "/?tab=privacidade&notice=wipe_session_renewed#privacy-control",
      },
    ];

    for (const item of cases) {
      const res = await fetch(`${base}${item.path}`, {
        method: "POST",
        headers: { origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(item.fields),
        redirect: "manual",
      });
      expect(res.status, item.path).toBe(302);
      expect(res.headers.get("location"), item.path).toBe(`/login?next=${encodeURIComponent(item.next)}`);
    }

    expect((await store.getUser(user.id))?.permission_mode).toBe("allowlist");
    expect((await store.getUser(user.id))?.retention_hours).toBe(72);
    expect((await store.getAccount(user.id))?.status).toBe("connected");
    expect((await store.getPrivacySummary(user.id, { includeMessageCache: true })).cachedMessages).toBeGreaterThan(0);

    const cookie = login("renovacao@example.com");
    for (const item of cases) {
      const res = await fetch(`${base}/?tab=privacidade&notice=${item.notice}`, { headers: { cookie } });
      expect(res.status, item.notice).toBe(200);
      const html = await res.text();
      expect(html).toContain('<a href="/?tab=privacidade" class="is-active" aria-current="page">');
      expect(html).not.toContain("notice-banner");
      expect(html).not.toMatch(/\bRAM\b/);
      const sectionStart = html.indexOf(`id="${item.section}"`);
      const sectionEnd = html.indexOf("</section>", sectionStart);
      const section = html.slice(sectionStart, sectionEnd);
      expect(sectionStart, item.notice).toBeGreaterThan(-1);
      expect(section).toContain(renewalText);
      expect(section).toMatch(new RegExp(`role="alert"[^>]*>[\\s\\S]*?${renewalText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
  });

  it("troca erros internos do pareamento por mensagem genérica", async () => {
    await seedPairing("erro-upstream@example.com");
    const cookie = login("erro-upstream@example.com");
    const generic = "Não foi possível iniciar a conexão agora. Tente novamente em instantes.";
    // O formulário de feedback do painel tem esta palavra no placeholder; o erro não pode vazar.
    const feedbackPlaceholder = 'placeholder="Ex.: a busca funcionou bem, mas a transcrição de áudio falhou..."';
    const expectGenericError = (html: string) => {
      const alertMatch = /<div class="callout callout-danger" role="alert">[\s\S]*?<div>([\s\S]*?)<\/div><\/div>/.exec(html);
      expect(alertMatch, "alerta de erro do pareamento").not.toBeNull();
      const alert = alertMatch![0];
      expect(alert).toContain(generic);
      expect(alert.toLowerCase()).not.toContain("falhou");
      expect(alert.toLowerCase()).not.toContain("wuzapi");
      expect(alert).not.toContain("/session/pairphone");
      expect(alert).not.toContain("500");
      expect(alert).not.toContain("boom");

      expect(html).toContain(feedbackPlaceholder);
      const withoutPlaceholder = html.replaceAll(feedbackPlaceholder, "");
      expect(withoutPlaceholder).not.toContain("falhou");
      expect(withoutPlaceholder.toLowerCase()).not.toContain("wuzapi");
      expect(withoutPlaceholder).not.toContain("/session/pairphone");
      expect(withoutPlaceholder).not.toContain("500 boom");
    };

    for (const message of [
      "WuzAPI /session/pairphone falhou: 500 boom",
      "WuzAPI indisponível",
      "Erro em /session/pairphone",
    ]) {
      wuz.pairPhone = async () => {
        throw new Error(message);
      };
      const res = await postForm("/pair/phone", cookie, {
        accept_risk: "1",
        country_code: "55",
        phone: "11 99999-9999",
      });
      expect(res.status).toBe(400);
      expectGenericError(await res.text());
    }

    wuz.connect = async () => {
      throw new Error("WuzAPI /session/connect falhou: 500 boom");
    };
    const qr = await postForm("/pair/qr", cookie, { accept_risk: "1" });
    expect(qr.status).toBe(400);
    expectGenericError(await qr.text());
  });

  it("preserva as mensagens de validação nossas no pareamento", async () => {
    await seedConnected("outro@example.com", "5511999999999");
    const cookie = login("validacao@example.com");
    const generic = "Não foi possível iniciar a conexão agora. Tente novamente em instantes.";

    const duplicate = await postForm("/pair/phone", cookie, {
      accept_risk: "1",
      country_code: "55",
      phone: "11 99999-9999",
    });
    expect(duplicate.status).toBe(400);
    const duplicateHtml = await duplicate.text();
    expect(duplicateHtml).toContain("Este número já está ligado a outro e-mail.");
    expect(duplicateHtml).not.toContain(generic);

    await seedConnected("trocando@example.com", "5511888887777");
    const change = await postForm("/pair/phone", login("trocando@example.com"), {
      accept_risk: "1",
      country_code: "55",
      phone: "21 98888-7777",
    });
    expect(change.status).toBe(400);
    const changeHtml = await change.text();
    expect(changeHtml).toContain("Cada e-mail pode conectar apenas um número.");
    expect(changeHtml).not.toContain(generic);

    const invalid = await postForm("/pair/phone", cookie, {
      accept_risk: "1",
      country_code: "55",
      phone: "123",
    });
    expect(invalid.status).toBe(400);
    const invalidHtml = await invalid.text();
    expect(invalidHtml).toContain("Confira o número: para +55 informe DDD + número.");
    expect(invalidHtml).not.toContain(generic);
  });

  it("publica o app somente em localhost, para o Caddy local alcançar", () => {
    const compose = readFileSync(join(ROOT, "docker-compose.yml"), "utf8");
    expect(compose).toContain('"127.0.0.1:3000:3000"');
    expect(compose).not.toContain('"3000:3000"');
    expect(compose).not.toMatch(/^\s*-\s*"3000:3000"\s*$/m);
  });

  it("versiona /styles.css e /app.js e diferencia o Cache-Control com e sem ?v=", async () => {
    await seedPairing("cache@example.com");
    const cookie = login("cache@example.com");
    const getHtml = async () => (await fetch(`${base}/?method=phone`, { headers: { cookie } })).text();

    const html = await getHtml();
    const stylesVersion = /\/styles\.css\?v=([0-9a-f]{10})/.exec(html)?.[1];
    const appVersion = /\/app\.js\?v=([0-9a-f]{10})/.exec(html)?.[1];
    expect(stylesVersion).toBeDefined();
    expect(appVersion).toBeDefined();

    // Determinístico: a mesma página serve sempre as mesmas versões.
    const htmlAgain = await getHtml();
    expect(htmlAgain).toContain(`/styles.css?v=${stylesVersion}`);
    expect(htmlAgain).toContain(`/app.js?v=${appVersion}`);

    const versionedCss = await fetch(`${base}/styles.css?v=${stylesVersion}`);
    expect(versionedCss.status).toBe(200);
    expect(versionedCss.headers.get("cache-control")).toContain("immutable");
    expect(versionedCss.headers.get("cache-control")).toContain("max-age=31536000");

    const versionedJs = await fetch(`${base}/app.js?v=${appVersion}`);
    expect(versionedJs.status).toBe(200);
    expect(versionedJs.headers.get("cache-control")).toContain("immutable");
    expect(versionedJs.headers.get("cache-control")).toContain("max-age=31536000");

    for (const path of ["/styles.css", "/app.js"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toContain("must-revalidate");
      expect(res.headers.get("cache-control")).toContain("max-age=0");
    }

    // Versão antiga/desconhecida nunca pode ser cacheada como imutável.
    for (const path of ["/styles.css", "/app.js"]) {
      const outdated = await fetch(`${base}${path}?v=outdated`);
      expect(outdated.status).toBe(200);
      expect(outdated.headers.get("cache-control")).toContain("must-revalidate");
      expect(outdated.headers.get("cache-control")).toContain("max-age=0");
      expect(outdated.headers.get("cache-control")).not.toContain("immutable");
    }
  });

  it("mantém país compacto na mesma linha e botão desabilitado evidente no CSS", () => {
    const css = readFileSync(join(ROOT, "public", "styles.css"), "utf8");
    const block = (selector: string): string => {
      const start = css.indexOf(`${selector} {`);
      expect(start, `seletor ${selector}`).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf("}", start) + 1);
    };

    const row = block(".pair-phone-row");
    expect(row).toContain("display: flex");
    expect(row).toContain("align-items: stretch");
    expect(row).toContain("flex-wrap: nowrap");

    const country = block(".pair-country");
    const widthPx = Number(/(?:^|[\s;{])width:\s*(\d+)px/.exec(country)?.[1]);
    const maxWidthPx = Number(/max-width:\s*(\d+)px/.exec(country)?.[1]);
    expect(widthPx).toBeGreaterThan(0);
    expect(widthPx).toBeLessThanOrEqual(96);
    expect(maxWidthPx).toBeGreaterThan(0);
    expect(maxWidthPx).toBeLessThanOrEqual(96);
    expect(country).toContain("font-variant-numeric: tabular-nums");

    // No mobile o seletor também fica em px (root de 15px não encolhe) e sem
    // reduzir font-size, para o iOS não aplicar auto-zoom no campo.
    const mobileCountry = css.slice(
      css.indexOf(".pair-country {", css.indexOf("@media (max-width: 600px)")),
    );
    const mobileBlock = mobileCountry.slice(0, mobileCountry.indexOf("}") + 1);
    const mobileWidthPx = Number(/(?:^|[\s;{])width:\s*(\d+)px/.exec(mobileBlock)?.[1]);
    const mobileMaxWidthPx = Number(/max-width:\s*(\d+)px/.exec(mobileBlock)?.[1]);
    expect(mobileWidthPx).toBeGreaterThan(0);
    expect(mobileWidthPx).toBeLessThanOrEqual(96);
    expect(mobileMaxWidthPx).toBeGreaterThan(0);
    expect(mobileMaxWidthPx).toBeLessThanOrEqual(96);
    expect(mobileBlock).not.toContain("font-size");

    const input = block(".pair-phone-row .input");
    expect(input).toContain("width: 0");
    expect(input).toContain("flex: 1 1 0%");
    expect(input).toContain("min-width: 0");

    const disabledStart = css.indexOf(".btn-primary:disabled,");
    expect(disabledStart).toBeGreaterThan(-1);
    const disabled = css.slice(disabledStart, css.indexOf("}", disabledStart) + 1);
    expect(disabled).toContain(".btn-primary[disabled]");
    expect(disabled).toContain("background: var(--surface-alt)");
    expect(disabled).toContain("border-color: var(--line)");
    expect(disabled).toContain("color: var(--muted)");
    expect(disabled).toContain("box-shadow: none");
    expect(disabled).toContain("cursor: not-allowed");
    expect(disabled).toContain("opacity: 0.72");
  });

  it("não expõe o nome do fornecedor interno em páginas públicas nem no painel", async () => {
    for (const path of ["/", "/privacidade", "/termos", "/seguranca"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect((await res.text()).toLowerCase()).not.toContain("wuzapi");
    }

    await seedPairing("publico-pair@example.com");
    const pairingHtml = await (await fetch(`${base}/`, { headers: { cookie: login("publico-pair@example.com") } })).text();
    expect(pairingHtml.toLowerCase()).not.toContain("wuzapi");

    await seedConnected("publico@example.com", "5511988887777");
    const cookie = login("publico@example.com");
    for (const tab of ["conversas", "grupos", "agentes", "privacidade"]) {
      const html = await (await fetch(`${base}/?tab=${tab}`, { headers: { cookie } })).text();
      expect(html.toLowerCase()).not.toContain("wuzapi");
    }
  });
});
