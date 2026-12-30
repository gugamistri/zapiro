import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseMessageEvent, parsePushNameEvent } from "../src/events.js";
import { refreshConnection } from "../src/pairing.js";
import { normalizeChatJid, phoneFromJid } from "../src/phone.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { chatDisplayLabel, obfuscatedLabel } from "../src/views/layout.js";
import { createWuzapiClient, parseContactList } from "../src/wuzapi.js";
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

describe("Melhorias de UX do painel mobile e sincronização de contatos", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
    wuz = new FakeWuzapi();
    const cfg = testConfig();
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

  async function seedConnected(email: string, phone: string | null = null) {
    const user = await store.ensureUser(email);
    const cfg = testConfig();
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

  async function login(email: string): Promise<string> {
    return testAuthCookie(email);
  }

  it("extrai telefone do JID em /session/status e exibe 4+4 no topo do painel", async () => {
    expect(normalizeChatJid("5511900000001:22@s.whatsapp.net")).toBe("5511900000001@s.whatsapp.net");
    expect(phoneFromJid("5511900000001:22@s.whatsapp.net")).toBe("5511900000001");
    expect(phoneFromJid("40000000000001@lid")).toBeNull();
    expect(phoneFromJid("120363000000000001@g.us")).toBeNull();

    const user = await seedConnected("topo@example.com", null);
    wuz.connected = true;
    wuz.loggedIn = true;
    wuz.jid = "5511900000001:17@s.whatsapp.net";

    const cookie = await login("topo@example.com");
    const html = await (await fetch(`${base}/`, { headers: { cookie } })).text();

    // O rótulo visível do topo continua sendo o telefone mascarado (4+4).
    const topButtonStart = html.indexOf('<button type="button" class="conn-pill conn-pill-btn"');
    expect(topButtonStart).toBeGreaterThan(-1);
    const topButtonEnd = html.indexOf("</button>", topButtonStart);
    const topButton = html.slice(topButtonStart, topButtonEnd);
    expect(topButton).toContain('<span class="conn-pill-label">5511••••0001</span>');
    expect(topButton).not.toContain("WhatsApp conectado");

    // "WhatsApp conectado" fica só no popover inicializado oculto.
    const popoverStart = html.indexOf(
      '<div class="conn-popover" id="conn-status-popover" role="dialog" aria-labelledby="conn-status-title" hidden>',
    );
    expect(popoverStart).toBeGreaterThan(-1);
    const headerEnd = html.indexOf("</header>", popoverStart);
    const popoverRegion = html.slice(popoverStart, headerEnd);
    expect(popoverRegion).toContain("WhatsApp conectado");
    expect(html.slice(0, popoverStart) + html.slice(headerEnd)).not.toContain("WhatsApp conectado");
    expect(html.match(/WhatsApp conectado/g)?.length).toBe(1);

    expect(html).not.toContain("5511900000001");
    expect(store.accountPhone(await store.getAccount(user.id))).toBe("5511900000001");
  });

  it("exibe número 4+4 abaixo do nome, sem duplicar contatos sem nome, e usa ícones de permissão à direita", async () => {
    const user = await seedConnected("lista@example.com", "5511988887777");
    await store.upsertChat(user.id, { jid: "5511912345678@s.whatsapp.net", name: "Maria Silva", isGroup: false, at: new Date("2026-12-20T17:06:00Z") });
    await store.setChatPermission(user.id, "5511912345678@s.whatsapp.net", "reply");

    await store.upsertChat(user.id, { jid: "5511922223333@s.whatsapp.net", name: null, isGroup: false, at: new Date("2026-12-20T16:40:00Z") });
    await store.setChatPermission(user.id, "5511922223333@s.whatsapp.net", "read");

    await store.upsertChat(user.id, { jid: "5511944445555@s.whatsapp.net", name: "Agência Exemplo Turismo", isGroup: false, at: new Date("2026-12-20T16:00:00Z") });
    await store.setChatPermission(user.id, "5511944445555@s.whatsapp.net", "blocked");

    await store.upsertChat(user.id, { jid: "120363000000000099@g.us", name: "Família", isGroup: true, at: new Date("2026-12-20T15:00:00Z") });

    const cookie = await login("lista@example.com");
    const html = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();

    // Nome + telefone mascarado 4+4 embaixo
    expect(html).toContain("Maria Silva");
    expect(html).toContain('<span class="chat-phone">5511••••5678</span>');
    expect(html).toContain("Agência Exemplo Turismo");
    expect(html).toContain('<span class="chat-phone">5511••••5555</span>');

    // Contato sem nome: aparece 1 vez só no título, nunca duplicado no subtexto
    expect(html).toContain('<span class="chat-name">5511••••3333</span>');
    expect(html).not.toContain('<span class="chat-phone">5511••••3333</span>');

    // Ícones à direita no lugar dos badges de texto
    expect(html).toContain("perm-icon-reply");
    expect(html).toContain('aria-label="Ler e enviar"');
    expect(html).toContain("perm-icon-read");
    expect(html).toContain('aria-label="Só leitura"');
    expect(html).toContain("perm-icon-blocked");
    expect(html).toContain('aria-label="Bloqueado"');
    expect(html).not.toContain("data-badge-for");

    // Privacidade: telefones crus nunca vazam no HTML
    expect(html).not.toContain("5511912345678");
    expect(html).not.toContain("5511922223333");
    expect(html).not.toContain("5511944445555");

    // Aba de grupos não mostra telefone de grupo
    const groupsHtml = await (await fetch(`${base}/?tab=grupos`, { headers: { cookie } })).text();
    expect(groupsHtml).toContain("Família");
    expect(groupsHtml).not.toContain('<span class="chat-phone">1203');
  });

  it("permite liberar envio (reply) para múltiplas conversas selecionadas na barra em lote", async () => {
    const user = await seedConnected("lote-reply@example.com", "5511988887777");
    const j1 = "5511911110001@s.whatsapp.net";
    const j2 = "5511911110002@s.whatsapp.net";
    await store.upsertChat(user.id, { jid: j1, name: "Contato 1", isGroup: false });
    await store.upsertChat(user.id, { jid: j2, name: "Contato 2", isGroup: false });
    await store.setChatPermission(user.id, j1, "blocked");
    await store.setChatPermission(user.id, j2, "read");

    const cookie = await login("lote-reply@example.com");
    const html = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();
    const bar = html.slice(html.indexOf('id="bulk-bar"'), html.indexOf('class="wa-sidebar-head"'));
    // Botão de envio não nasce desabilitado
    expect(bar).toContain('data-bulk-action="reply"');
    expect(bar).not.toMatch(/data-bulk-action="reply"[^>]*disabled/);

    const res = await fetch(`${base}/api/chats/bulk-permission`, {
      method: "POST",
      headers: { cookie, origin: new URL(base).origin, "content-type": "application/json" },
      body: JSON.stringify({
        chats: [store.opaqueChatId(j1), store.opaqueChatId(j2)],
        permission: "reply",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { updated: number };
    expect(body.updated).toBe(2);
    expect((await store.getChat(user.id, j1))?.permission).toBe("reply");
    expect((await store.getChat(user.id, j2))?.permission).toBe("reply");
  });

  it("resolve @lid, importa contatos válidos por padrão e funde o self-chat @lid no telefone real", async () => {
    // 1. parseMessageEvent resolve @lid usando SenderAlt/RecipientAlt (e campos PN/ChatAlt)
    const incomingLid = parseMessageEvent({
      Info: {
        ID: "m1",
        Chat: "40000000000001@lid",
        Sender: "40000000000001@lid",
        SenderAlt: "5511977776666:10@s.whatsapp.net",
        IsGroup: false,
        IsFromMe: false,
        PushName: "Carla Mendes",
        Timestamp: "2026-12-20T18:00:00Z",
      },
      Message: { conversation: "Oi!" },
    });
    expect(incomingLid?.chatJid).toBe("5511977776666@s.whatsapp.net");

    const outgoingLid = parseMessageEvent({
      Info: {
        ID: "m2",
        Chat: "70000000000001@lid",
        Sender: "5511900000001@s.whatsapp.net",
        RecipientAlt: "5511988881111@s.whatsapp.net",
        IsGroup: false,
        IsFromMe: true,
        PushName: "Gabriel Monteiro",
        Timestamp: "2026-12-20T18:05:00Z",
      },
      Message: { conversation: "Tudo bem?" },
    });
    expect(outgoingLid?.chatJid).toBe("5511988881111@s.whatsapp.net");

    const outgoingPn = parseMessageEvent({
      Info: {
        ID: "m3",
        Chat: "70000000000002@lid",
        Sender: "5511900000001@s.whatsapp.net",
        RecipientPN: "5511988881112@s.whatsapp.net",
        IsGroup: false,
        IsFromMe: true,
        PushName: "Gabriel Monteiro",
        Timestamp: "2026-12-20T18:06:00Z",
      },
      Message: { conversation: "Oi de novo" },
    });
    expect(outgoingPn?.chatJid).toBe("5511988881112@s.whatsapp.net");

    // 2. ingestParsed com fromMe=true NÃO grava o PushName do próprio dono como nome do contato...
    const user = await seedConnected("sync@example.com", "5511900000001");
    await store.ingestParsed(user.id, outgoingLid!);
    const chatOut = await store.getChat(user.id, "5511988881111@s.whatsapp.net");
    expect(chatOut?.name).toBeNull();

    // ...exceto no chat consigo mesmo, que recebe o sufixo "(você)".
    await store.ingestParsed(user.id, {
      ...outgoingLid!,
      waId: "self-1",
      chatJid: "5511900000001@s.whatsapp.net",
      senderJid: "5511900000001@s.whatsapp.net",
      senderName: "Gabriel Monteiro",
    });
    expect((await store.getChat(user.id, "5511900000001@s.whatsapp.net"))?.name).toBe("Gabriel Monteiro (você)");

    // 3. parseContactList prioriza FullName e ignora grupos; @lid com nome só enriquece.
    const parsedContacts = parseContactList({
      "5511988881111@s.whatsapp.net": { Found: true, FullName: "Pedro Costa", PushName: "Pedrinho" },
      "5511900009999@s.whatsapp.net": { Found: true, FullName: "Contato Sem Conversa" },
      "5511900000001@s.whatsapp.net": { Found: true, FullName: "Gabriel Monteiro" },
      "888000111@lid": { Found: true, FullName: "Contato LID Nomeado" },
      "120363000000000001@g.us": { Found: true, FullName: "Grupo Ignorado" },
    });
    expect(parsedContacts).toEqual([
      { jid: "5511988881111@s.whatsapp.net", name: "Pedro Costa" },
      { jid: "5511900009999@s.whatsapp.net", name: "Contato Sem Conversa" },
      { jid: "5511900000001@s.whatsapp.net", name: "Gabriel Monteiro" },
      { jid: "888000111@lid", name: "Contato LID Nomeado" },
    ]);

    // 4. getLidForPhone extrai LID/JID e devolve null em 404.
    const fakeFetch = (async (url: string) => {
      if (String(url).endsWith("/user/lid/5511900000001")) {
        return new Response(JSON.stringify({ success: true, data: { LID: "40000000000001@lid" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).endsWith("/user/contacts")) {
        return new Response(JSON.stringify({ success: true, data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi.test", "admin", fakeFetch);
    expect(await client.getLidForPhone("tok", "5511900000001")).toBe("40000000000001@lid");
    expect(await client.getLidForPhone("tok", "5511900000000")).toBeNull();

    // 5. Prepara chats: contato existente com permissão/last_message, self-chat @lid
    // e um @lid sem nome que nunca deve virar telefone falso.
    const pedroJid = "5511988881111@s.whatsapp.net";
    await store.setChatPermission(user.id, pedroJid, "blocked");
    const pedroBefore = await store.getChat(user.id, pedroJid);
    const ownLid = "40000000000001@lid";
    const ownPhoneJid = "5511900000001@s.whatsapp.net";
    const namedLid = "888000111@lid";
    const anonymousLid = "1000000000003@lid";
    const ownLidAt = new Date("2026-12-21T12:00:00Z");
    await store.upsertChat(user.id, { jid: ownPhoneJid, name: null, isGroup: false, at: new Date("2026-12-20T09:00:00Z") });
    await store.upsertChat(user.id, { jid: ownLid, name: null, isGroup: false, at: ownLidAt });
    await store.setChatPermission(user.id, ownLid, "reply");
    await store.upsertChat(user.id, { jid: namedLid, name: null, isGroup: false });
    await store.upsertChat(user.id, { jid: anonymousLid, name: null, isGroup: false });

    wuz.connected = true;
    wuz.loggedIn = true;
    wuz.jid = "5511900000001@s.whatsapp.net";
    wuz.contactsList = parsedContacts;
    wuz.lidByPhone.set("5511900000001", ownLid);
    await refreshConnection(store, user.id);

    // Contato da agenda sem conversa AGORA é importado por padrão, em só leitura e sem mensagem.
    const imported = await store.getChat(user.id, "5511900009999@s.whatsapp.net");
    expect(imported?.name).toBe("Contato Sem Conversa");
    expect(imported?.is_group).toBe(false);
    expect(imported?.permission).toBe("read");
    expect(imported?.last_message_at).toBeNull();

    // Conflito não sobrescreve permissão nem last_message_at, mas atualiza o nome.
    const pedroAfter = await store.getChat(user.id, pedroJid);
    expect(pedroAfter?.name).toBe("Pedro Costa");
    expect(pedroAfter?.permission).toBe("blocked");
    expect(new Date(pedroAfter!.last_message_at!).toISOString()).toBe(new Date(pedroBefore!.last_message_at!).toISOString());

    // @lid com nome enriquece a conversa existente; @lid continua sem ser importado.
    expect((await store.getChat(user.id, namedLid))?.name).toBe("Contato LID Nomeado");
    expect(await store.getChat(user.id, "888000111@s.whatsapp.net")).toBeNull();

    // Self-chat @lid é fundido no telefone real, com última mensagem, permissão e nome do dono.
    const ownerChat = await store.getChat(user.id, ownPhoneJid);
    expect(ownerChat?.name).toBe("Gabriel Monteiro (você)");
    expect(ownerChat?.permission).toBe("reply");
    expect(new Date(ownerChat!.last_message_at!).toISOString()).toBe(ownLidAt.toISOString());
    expect(await store.getChat(user.id, ownLid)).toBeNull();
    expect(wuz.getLidCalls).toContain("5511900000001");

    // 6. Evento PushName atualiza conversa individual existente
    const pnEvent = parsePushNameEvent({ JID: "5511988881111@s.whatsapp.net", NewPushName: "Pedro C." });
    expect(pnEvent).toEqual({ jids: ["5511988881111@s.whatsapp.net"], name: "Pedro C." });
    await store.ingestPushNameEvent(user.id, { JID: "5511988881111@s.whatsapp.net", NewPushName: "Pedro C." });
    expect((await store.getChat(user.id, pedroJid))?.name).toBe("Pedro C.");

    // 7. UI nunca formata @lid como telefone falso.
    expect(chatDisplayLabel({ name: null, jid: anonymousLid })).toBe("Contato sem nome");
    expect(chatDisplayLabel({ name: "1000000000003", jid: anonymousLid })).toBe("Contato sem nome");
    expect(chatDisplayLabel({ name: "Fulano", jid: anonymousLid })).toBe("Fulano");
    expect(obfuscatedLabel({ name: null, jid: anonymousLid })).toBe("Contato sem nome");

    const cookie = await login("sync@example.com");
    const html = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();
    expect(html).toContain("Contato sem nome");
    expect(html).not.toContain("1000••••0003");
    expect(html).not.toContain("@lid");
    expect(html).toContain("Gabriel Monteiro (você)");

    const api = (await (await fetch(`${base}/api/chats?tab=conversas&limit=100`, { headers: { cookie } })).json()) as {
      items: Array<{ label: string; maskedPhone: string; showPhoneSubline: boolean }>;
    };
    const anonymous = api.items.find((item) => item.label === "Contato sem nome");
    expect(anonymous).toBeTruthy();
    expect(anonymous?.maskedPhone).toBe("");
    expect(anonymous?.showPhoneSubline).toBe(false);
  });

  it("importa centenas de contatos em blocos de 200 sem quebrar o INSERT multi-linha", async () => {
    const user = await seedConnected("lote-contatos@example.com", "5511900000001");
    wuz.connected = true;
    wuz.loggedIn = true;
    wuz.jid = "5511900000001@s.whatsapp.net";
    wuz.contactsList = Array.from({ length: 250 }, (_, index) => ({
      jid: `55119${String(index).padStart(7, "0")}@s.whatsapp.net`,
      name: `Contato Lote ${index}`,
    }));

    await refreshConnection(store, user.id);

    const counts = await store.getChatTabCounts(user.id, false);
    expect(counts.all).toBe(250);
    expect(counts.read).toBe(250);
    expect(counts.reply).toBe(0);
    const last = await store.getChat(user.id, "55119" + String(249).padStart(7, "0") + "@s.whatsapp.net");
    expect(last?.name).toBe("Contato Lote 249");
    expect(last?.last_message_at).toBeNull();
  });
});
