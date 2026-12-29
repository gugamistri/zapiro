import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { decryptText, encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseMessageEvent } from "../src/events.js";
import { IdentityCache, NAME_RANK_AGENDA } from "../src/identity.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { formatPhoneDisplay } from "../src/phone.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const GROUP = "120363000000000001@g.us";
const OWNER_PHONE = "5511900000001";
const OWNER_LID = "200000000000002@lid";
const LID = "300000000000001@lid";
const PHONE = "5511999999999@s.whatsapp.net";
const PHONE_2 = "5511888888888@s.whatsapp.net";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
}
let ctx: Ctx;

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, wuz, createTranscriber(config), cache);
  ctx = { db, store, wuz, cache };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.db.close();
});

async function seedConnected(email: string, phone = OWNER_PHONE) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, phone);
  await ctx.db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  ctx.wuz.lidByPhone.set(phone, OWNER_LID);
  return user;
}

function liveGroupEvent(
  id: string,
  opts: {
    sender?: string;
    senderAlt?: string;
    pushName?: string;
    fromMe?: boolean;
    content?: Record<string, unknown>;
    contextInfo?: Record<string, unknown>;
    timestamp?: string;
  } = {},
) {
  const content = opts.content ?? { extendedTextMessage: { text: "oi" } };
  if (opts.contextInfo) {
    if ("conversation" in content) {
      // conversation não carrega contextInfo; usa extendedTextMessage quando há menções.
    } else if ("extendedTextMessage" in content) {
      (content.extendedTextMessage as Record<string, unknown>).contextInfo = opts.contextInfo;
    } else {
      const [key] = Object.keys(content);
      const inner = content[key];
      if (inner && typeof inner === "object") {
        (inner as Record<string, unknown>).contextInfo = opts.contextInfo;
      }
    }
  }
  return {
    Info: {
      ID: id,
      Chat: GROUP,
      IsGroup: true,
      IsFromMe: opts.fromMe ?? false,
      Sender: opts.sender ?? LID,
      ...(opts.senderAlt ? { SenderAlt: opts.senderAlt } : {}),
      ...(opts.pushName ? { PushName: opts.pushName } : {}),
      Timestamp: opts.timestamp ?? new Date().toISOString(),
    },
    Message: content,
  };
}

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

describe("formatPhoneDisplay", () => {
  it("formata Brasil e outros países e rejeita LID/curtos", () => {
    expect(formatPhoneDisplay("5511999999999")).toBe("+55 11 99999-9999");
    expect(formatPhoneDisplay("5511999999999@s.whatsapp.net")).toBe("+55 11 99999-9999");
    expect(formatPhoneDisplay("551188888888")).toBe("+55 11 8888-8888");
    expect(formatPhoneDisplay("351912345678")).toBe("+351 912345678");
    expect(formatPhoneDisplay(LID)).toBeNull();
    expect(formatPhoneDisplay("123")).toBeNull();
    expect(formatPhoneDisplay(null)).toBeNull();
  });
});

describe("parsedor de remetente em grupo", () => {
  it("guarda Sender @lid e SenderAlt telefone sem sufixo de dispositivo", () => {
    const parsed = parseMessageEvent(liveGroupEvent("g-parse", {
      sender: LID,
      senderAlt: "5511999999999:12@s.whatsapp.net",
      pushName: "Ana",
    }));
    expect(parsed).toMatchObject({
      chatJid: GROUP,
      isGroup: true,
      senderJid: LID,
      senderAltJid: PHONE,
      senderName: "Ana",
    });
  });

  it("não regride a resolução 1:1 (candidatos só do lado do contato)", () => {
    const incoming = parseMessageEvent({
      Info: {
        ID: "i1",
        Chat: "70000000000001@lid",
        Sender: "70000000000001@lid",
        SenderAlt: PHONE,
        RecipientAlt: `${OWNER_PHONE}@s.whatsapp.net`,
        IsGroup: false,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
      Message: { conversation: "oi" },
    });
    expect(incoming?.chatJid).toBe(PHONE);
    expect(incoming?.senderAltJid).toBe(PHONE);

    const incomingOwnerOnly = parseMessageEvent({
      Info: {
        ID: "i2",
        Chat: "70000000000001@lid",
        Sender: "70000000000001@lid",
        RecipientAlt: `${OWNER_PHONE}@s.whatsapp.net`,
        RecipientPN: `${OWNER_PHONE}@s.whatsapp.net`,
        IsGroup: false,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
      Message: { conversation: "oi" },
    });
    expect(incomingOwnerOnly?.chatJid).toBe("70000000000001@lid");

    const outgoing = parseMessageEvent({
      Info: {
        ID: "o1",
        Chat: "70000000000001@lid",
        Sender: `${OWNER_PHONE}@s.whatsapp.net`,
        SenderAlt: `${OWNER_PHONE}@s.whatsapp.net`,
        RecipientAlt: PHONE,
        IsGroup: false,
        IsFromMe: true,
        Timestamp: new Date().toISOString(),
      },
      Message: { conversation: "oi" },
    });
    expect(outgoing?.chatJid).toBe(PHONE);
    expect(outgoing?.senderAltJid).toBeNull();
  });

  it("captura contextInfo em extendedText e dentro de wrapper ephemeral image", () => {
    const extended = parseMessageEvent(liveGroupEvent("m-ext", {
      content: { extendedTextMessage: { text: "@300000000000001 oi" } },
      contextInfo: { mentionedJID: [LID] },
    }));
    expect(extended?.mentionJids).toEqual([LID]);
    expect(extended?.mentionAllHint).toBeUndefined();

    const wrapped = parseMessageEvent(liveGroupEvent("m-wrap", {
      content: {
        ephemeralMessage: {
          message: {
            imageMessage: {
              caption: "foto",
              contextInfo: { mentionedJid: [PHONE] },
            },
          },
        },
      },
    }));
    expect(wrapped?.mentionJids).toEqual([PHONE]);
    expect(wrapped?.kind).toBe("image");
  });
});

describe("resolução de from em listMessages", () => {
  it("agenda vence PushName; from é nome legível e from_id é o @lid original", async () => {
    const user = await seedConnected("agenda@example.com");
    ctx.wuz.contactsList = [{ jid: PHONE, name: "Ana Agenda", source: "agenda" }];
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("g1", {
      sender: LID,
      senderAlt: PHONE,
      pushName: "Ana Push",
      content: { conversation: "mensagem" },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      from: "Ana Agenda",
      from_id: LID,
      from_me: false,
      readable: true,
      unsupported: false,
    });
    expect(String(messages[0]?.from)).not.toContain("@lid");
  });

  it("sem nome e com telefone mapeado usa telefone formatado", async () => {
    const user = await seedConnected("telefone@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("g2", {
      sender: LID,
      senderAlt: PHONE,
      content: { conversation: "sem nome" },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.from).toBe("+55 11 99999-9999");
    expect(messages[0]?.from_id).toBe(LID);
  });

  it("sem telefone e sem nome usa Participante desconhecido com últimos 4 dígitos", async () => {
    const user = await seedConnected("fallback@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("g3", {
      sender: LID,
      content: { conversation: "ninguém sabe" },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.from).toBe("Participante desconhecido (…0001)");
    expect(messages[0]?.from_id).toBe(LID);
  });

  it("fromMe em grupo aparece como Você", async () => {
    const user = await seedConnected("fromme@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("g4", {
      sender: `${OWNER_PHONE}@s.whatsapp.net`,
      pushName: "Gabriel",
      fromMe: true,
      content: { conversation: "eu falei" },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.from).toBe("Você");
  });

  it("troca @dígitos do LID por @Nome e expõe mentions/mention_ids", async () => {
    const user = await seedConnected("mencoes@example.com");
    ctx.wuz.contactsList = [{ jid: PHONE, name: "Ana Agenda" }];
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("g5", {
      sender: LID,
      senderAlt: PHONE,
      pushName: "Ana Push",
      content: { extendedTextMessage: { text: "Oi @300000000000001, tudo bem?" } },
      contextInfo: { mentionedJID: [LID] },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.text).toBe("Oi @Ana Agenda, tudo bem?");
    expect(messages[0]?.mentions).toEqual(["Ana Agenda"]);
    expect(messages[0]?.mention_ids).toEqual([LID]);
    expect(messages[0]?.mentions_me).toBe(false);
    expect(messages[0]?.mentions_all).toBe(false);
  });

  it("mentions_me true para telefone ou LID do dono e false em @all", async () => {
    const user = await seedConnected("mentionsme@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("me-phone", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "chamando dono" } },
      contextInfo: { mentionedJID: [`${OWNER_PHONE}@s.whatsapp.net`] },
    }));
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("me-lid", {
      sender: PHONE_2,
      content: { extendedTextMessage: { text: "chamando dono de novo" } },
      contextInfo: { mentionedJID: [OWNER_LID] },
    }));
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("all-owner", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "Atenção @all" } },
      contextInfo: { mentionedJID: [`${OWNER_PHONE}@s.whatsapp.net`], nonJIDMentions: 1 },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    const byId = new Map(messages.map((m) => [String(m.id), m]));
    expect(byId.get("me-phone")).toMatchObject({ mentions_me: true, mentions_all: false });
    expect(byId.get("me-lid")).toMatchObject({ mentions_me: true, mentions_all: false });
    expect(byId.get("all-owner")).toMatchObject({ mentions_me: false, mentions_all: true });
    expect(byId.get("all-owner")?.mentions).toContain("todos");
  });

  it("nonJIDMentions só liga mentions_all com @all ou sem JIDs", async () => {
    const user = await seedConnected("nonjid@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("todos", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "Bora @todos" } },
      contextInfo: { nonJIDMentions: 1 },
    }));
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("parcial", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "só um" } },
      contextInfo: { nonJIDMentions: 1, mentionedJID: [LID] },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    const byId = new Map(messages.map((m) => [String(m.id), m]));
    expect(byId.get("todos")).toMatchObject({ mentions_all: true, mentions_me: false });
    expect(byId.get("parcial")).toMatchObject({ mentions_all: false });
  });

  it("heurística de 80% dos participantes liga mentions_all e zera mentions_me", async () => {
    const user = await seedConnected("cobertura@example.com");
    const participants = [
      { phoneJid: `${OWNER_PHONE}@s.whatsapp.net`, lidJid: OWNER_LID, displayName: null },
      { phoneJid: PHONE, lidJid: LID, displayName: null },
      { phoneJid: PHONE_2, lidJid: "555500000000001@lid", displayName: null },
      { phoneJid: "5511777777777@s.whatsapp.net", lidJid: "555500000000002@lid", displayName: null },
      { phoneJid: "5511666666666@s.whatsapp.net", lidJid: "555500000000003@lid", displayName: null },
    ];
    ctx.wuz.groupInfos.set(GROUP, { jid: GROUP, name: "Grupo", participants });
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("quase-todos", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "mencionando" } },
      contextInfo: {
        mentionedJID: [
          `${OWNER_PHONE}@s.whatsapp.net`,
          LID,
          PHONE_2,
          "5511777777777@s.whatsapp.net",
        ],
      },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]).toMatchObject({ mentions_all: true, mentions_me: false });
  });

  it("groupMentions entra em mentions sem ligar mentions_all", async () => {
    const user = await seedConnected("groupmention@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("gm1", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "veja o outro grupo" } },
      contextInfo: { groupMentions: [{ groupJID: "120363999999999999@g.us", groupSubject: "Outro grupo" }] },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.mentions).toContain("Outro grupo");
    expect(messages[0]?.mentions_all).toBe(false);
    expect(String(messages[0]?.text)).not.toContain("120363999999999999");
  });
});

describe("HistorySync, cache antigo, chamadas e privacidade", () => {
  it("resolve participante @lid no HistorySync na leitura sem criar chat para participante", async () => {
    const user = await seedConnected("hist@example.com");
    ctx.wuz.contactsList = [{ jid: PHONE, name: "Bruno Agenda" }];
    const event = {
      Data: {
        syncType: 3,
        phoneNumberToLidMappings: [{ pnJID: PHONE, lidJID: LID }],
        conversations: [
          {
            ID: GROUP,
            name: "Família",
            messages: [
              {
                message: {
                  key: { remoteJID: GROUP, fromMe: false, ID: "h-g1", participant: LID },
                  messageTimestamp: secsAgo(1),
                  message: { conversation: "histórico" },
                },
              },
            ],
          },
        ],
      },
    };
    await ctx.store.ingestHistorySyncEvent(user.id, event);
    expect(await ctx.store.getChat(user.id, LID)).toBeNull();
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]).toMatchObject({ from: "Bruno Agenda", from_id: LID, text: "histórico" });
    expect(await ctx.store.getChat(user.id, LID)).toBeNull();
  });

  it("resolve entrada antiga do cache montada só com senderJid @lid e senderName", async () => {
    const user = await seedConnected("legacy@example.com");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Antigo" });
    const sentAt = new Date(Date.now() - HOUR);
    const payload = {
      chatJid: GROUP,
      waId: "old-1",
      senderJid: LID,
      senderName: "Nome Antigo",
      fromMe: false,
      kind: "text",
      text: "texto antigo",
      media: null,
      sentAt: sentAt.toISOString(),
      expiresAt: new Date(sentAt.getTime() + 24 * HOUR).toISOString(),
    };
    await ctx.cache.put(
      {
        userId: user.id,
        chatHash: ctx.store.jidHash(GROUP),
        waId: "old-1",
        payload: encryptText(ctx.store.config.messageEncryptionKey, JSON.stringify(payload)),
        sentAtMs: sentAt.getTime(),
        expiresAtMs: sentAt.getTime() + 24 * HOUR,
      },
      50,
    );
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]).toMatchObject({ id: "old-1", from: "Nome Antigo", from_id: LID });
  });

  it("segunda leitura no mesmo grupo não repete /group/info", async () => {
    const user = await seedConnected("throttle@example.com");
    ctx.wuz.groupInfos.set(GROUP, {
      jid: GROUP,
      name: "Grupo",
      participants: [{ phoneJid: PHONE, lidJid: LID, displayName: "Ana" }],
    });
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("t1", {
      sender: LID,
      senderAlt: PHONE,
      content: { conversation: "oi" },
    }));
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.groupInfoCalls.filter((jid) => jid === GROUP)).toHaveLength(1);
  });

  it("conversa bloqueada não recebe mensagem nem undecryptable no cache", async () => {
    const user = await seedConnected("blocked@example.com");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Bloqueado" });
    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("b1", {
      sender: PHONE,
      content: { conversation: "não entra" },
    }));
    await ctx.store.ingestUndecryptableEvent(user.id, {
      Info: {
        ID: "b2",
        Chat: GROUP,
        Sender: PHONE,
        IsGroup: true,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
      IsUnavailable: true,
      UnavailableType: "sender_drop",
    });
    const entries = await ctx.cache.listChat(user.id, ctx.store.jidHash(GROUP), 50);
    expect(entries).toEqual([]);
  });

  it("não loga nomes, telefones nem JIDs durante a resolução", async () => {
    const user = await seedConnected("logs@example.com");
    ctx.wuz.contactsList = [{ jid: PHONE, name: "Nome Secreto" }];
    const captured: string[] = [];
    for (const method of ["debug", "info", "log"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        captured.push(args.map((arg) => String(arg)).join(" "));
      });
    }
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("log-1", {
      sender: LID,
      senderAlt: PHONE,
      pushName: "Push Secreto",
      content: { conversation: "oi" },
    }));
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    const dump = captured.join("\n");
    expect(dump).not.toContain("Nome Secreto");
    expect(dump).not.toContain("Push Secreto");
    expect(dump).not.toContain(OWNER_PHONE);
    expect(dump).not.toContain("5511999999999");
    expect(dump).not.toContain(LID);
    expect(dump).not.toContain(OWNER_LID);
  });

  it("search_messages e prévia de list_chats usam o texto apresentado e from resolvido", async () => {
    const user = await seedConnected("search-present@example.com");
    ctx.wuz.contactsList = [{ jid: PHONE, name: "Ana Agenda" }];
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("s-resolvido", {
      sender: LID,
      senderAlt: PHONE,
      pushName: "Ana Push",
      content: { extendedTextMessage: { text: "Oi @300000000000001" } },
      contextInfo: { mentionedJID: [LID] },
    }));
    const byName = await ctx.store.searchMessages(user.id, "Ana Agenda", 10);
    expect(byName).toHaveLength(1);
    expect(byName[0]).toMatchObject({
      id: "s-resolvido",
      from: "Ana Agenda",
      from_id: LID,
      text: "Oi @Ana Agenda",
    });
    // Busca pelo número cru também continua encontrando a mensagem.
    const byDigits = await ctx.store.searchMessages(user.id, "300000000000001", 10);
    expect(byDigits.map((m) => m.id)).toContain("s-resolvido");

    const legacyChat = "5511900001111@s.whatsapp.net";
    await ctx.store.upsertChat(user.id, { jid: legacyChat, isGroup: false, name: "Legado" });
    await ctx.store.ingestParsed(user.id, {
      waId: "legado-preview",
      chatJid: legacyChat,
      senderJid: legacyChat,
      senderName: "Legado",
      fromMe: false,
      isGroup: false,
      kind: "other",
      text: "[mensagem]",
      sentAt: new Date(),
      media: null,
    });
    expect(await ctx.store.cachedPreview(user.id, legacyChat)).toBe("[tipo de mensagem não suportado]");
  });

  it("payload antigo não é regravado na leitura", async () => {
    const user = await seedConnected("naoregrava@example.com");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Antigo" });
    const payload = {
      chatJid: GROUP,
      waId: "raw-1",
      senderJid: LID,
      senderName: "Ana",
      fromMe: false,
      kind: "image",
      text: "foto na praia",
      media: null,
      sentAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
    };
    await ctx.cache.put(
      {
        userId: user.id,
        chatHash: ctx.store.jidHash(GROUP),
        waId: "raw-1",
        payload: encryptText(ctx.store.config.messageEncryptionKey, JSON.stringify(payload)),
        sentAtMs: Date.now(),
        expiresAtMs: Date.now() + 24 * HOUR,
      },
      50,
    );
    const before = (await ctx.cache.get(user.id, ctx.store.jidHash(GROUP), "raw-1"))!.payload;
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    const after = (await ctx.cache.get(user.id, ctx.store.jidHash(GROUP), "raw-1"))!.payload;
    expect(after).toBe(before);
    expect(JSON.parse(decryptText(ctx.store.config.messageEncryptionKey, after)).text).toBe("foto na praia");
  });
});


describe("correções da revisão", () => {
  it("placeholder undecryptable no alias @lid é substituído pelo real no mesmo id sem duplicar", async () => {
    const user = await seedConnected("alias-replace@example.com");
    const lidChat = "70000000000001@lid";
    const phoneJid = "5511977776666@s.whatsapp.net";
    await ctx.store.ingestUndecryptableEvent(user.id, {
      Info: {
        ID: "alias-id",
        Chat: lidChat,
        Sender: lidChat,
        IsGroup: false,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
      UnavailableType: "sender_drop",
    });
    expect((await ctx.store.listMessages(user.id, lidChat, 5, false))[0]?.text)
      .toContain("não descriptografada");

    // O real resolve para o telefone e traz o @lid como altChatJid.
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "alias-id",
        Chat: lidChat,
        Sender: lidChat,
        SenderAlt: phoneJid,
        IsGroup: false,
        IsFromMe: false,
        PushName: "Ana",
        Timestamp: new Date().toISOString(),
      },
      Message: { conversation: "agora sim" },
    });
    const lidEntries = await ctx.cache.listChat(user.id, ctx.store.jidHash(lidChat), 20);
    const phoneEntries = await ctx.cache.listChat(user.id, ctx.store.jidHash(phoneJid), 20);
    expect(lidEntries).toHaveLength(1);
    expect(phoneEntries).toEqual([]);
    const lidMessages = await ctx.store.listMessages(user.id, lidChat, 5, false);
    expect(lidMessages).toHaveLength(1);
    expect(lidMessages[0]).toMatchObject({
      id: "alias-id",
      text: "agora sim",
      readable: true,
      unsupported: false,
    });
  });

  it("bloqueio no alias @lid vale para mensagem ao vivo e UndecryptableMessage", async () => {
    const user = await seedConnected("alias-blocked@example.com");
    const lidChat = "70000000000001@lid";
    const phoneJid = "5511977776666@s.whatsapp.net";
    await ctx.store.upsertChat(user.id, { jid: lidChat, isGroup: false, name: "Pessoa" });
    await ctx.store.setChatPermission(user.id, lidChat, "blocked");

    const timestamp = new Date().toISOString();
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "bl-1",
        Chat: lidChat,
        Sender: lidChat,
        SenderAlt: phoneJid,
        IsGroup: false,
        IsFromMe: false,
        PushName: "Ana",
        Timestamp: timestamp,
      },
      Message: { conversation: "não entra" },
    });
    await ctx.store.ingestUndecryptableEvent(user.id, {
      Info: {
        ID: "bl-2",
        Chat: lidChat,
        Sender: lidChat,
        SenderAlt: phoneJid,
        IsGroup: false,
        IsFromMe: false,
        Timestamp: timestamp,
      },
    });
    expect(await ctx.cache.listChat(user.id, ctx.store.jidHash(lidChat), 50)).toEqual([]);
    expect(await ctx.cache.listChat(user.id, ctx.store.jidHash(phoneJid), 50)).toEqual([]);
  });

  it("diretório de identidade usa timestamp próprio e não impede syncContactNames/importação", async () => {
    const user = await seedConnected("contacts-timestamp@example.com");
    const contactPhone = "5511944443333";
    const contactJid = `${contactPhone}@s.whatsapp.net`;
    ctx.wuz.contactsList = [{ jid: contactJid, name: "Contato Agenda", source: "agenda" }];
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("ct-ts", {
      sender: PHONE,
      content: { conversation: "oi" },
    }));
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.listContactsCalls).toBe(1);

    await ctx.store.syncContactNames(user.id);
    expect(await ctx.store.getChat(user.id, contactJid)).toMatchObject({ name: "Contato Agenda" });
    const callsAfterSync = ctx.wuz.listContactsCalls;

    await ctx.store.clearMessageCache(user.id);
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("ct-ts2", {
      sender: PHONE,
      content: { conversation: "oi de novo" },
    }));
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.listContactsCalls).toBeGreaterThan(callsAfterSync);
    const callsAfterClear = ctx.wuz.listContactsCalls;

    ctx.store.clearOnDemandState(user.id);
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.listContactsCalls).toBeGreaterThan(callsAfterClear);
  });

  it("busca LID de telefone conhecido da agenda e resolve menção por @lid", async () => {
    const user = await seedConnected("lid-known@example.com");
    const contactPhone = "5511944443333";
    const contactLid = "999888777666555@lid";
    ctx.wuz.contactsList = [{
      jid: `${contactPhone}@s.whatsapp.net`,
      name: "Carla Agenda",
      source: "agenda",
    }];
    ctx.wuz.lidByPhone.set(contactPhone, contactLid);
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("lid-mention", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "Oi @999888777666555" } },
      contextInfo: { mentionedJID: [contactLid] },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.text).toBe("Oi @Carla Agenda");
    expect(messages[0]?.mentions).toEqual(["Carla Agenda"]);
    expect(ctx.wuz.getLidCalls[0]).toBe(OWNER_PHONE);
    expect(ctx.wuz.getLidCalls).toContain(contactPhone);
  });

  it("limita GET /user/lid a 5 por passagem (dono primeiro)", async () => {
    const user = await seedConnected("lid-cap@example.com");
    const phones: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const phone = `551190000${1000 + i}`;
      phones.push(phone);
      ctx.wuz.lidByPhone.set(phone, `999000000${1000 + i}@lid`);
    }
    ctx.wuz.contactsList = phones.map((phone, index) => ({
      jid: `${phone}@s.whatsapp.net`,
      name: `Contato ${index}`,
      source: "agenda" as const,
    }));
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("lid-cap-msg", {
      sender: PHONE,
      content: { conversation: "oi" },
    }));
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.getLidCalls).toHaveLength(5);
    expect(ctx.wuz.getLidCalls[0]).toBe(OWNER_PHONE);
    expect(new Set(ctx.wuz.getLidCalls).size).toBe(5);

    await ctx.store.listMessages(user.id, GROUP, 10, false);
    // Dono + 7 contatos + telefone do remetente conhecido na mensagem.
    expect(ctx.wuz.getLidCalls).toHaveLength(9);
    expect(new Set(ctx.wuz.getLidCalls).size).toBe(9);
  });

  it("cache negativo de LID evita repetir GET /user/lid do mesmo telefone", async () => {
    const user = await seedConnected("lid-negative@example.com");
    const contactPhone = "5511955554444";
    ctx.wuz.contactsList = [{
      jid: `${contactPhone}@s.whatsapp.net`,
      name: "Sem Lid",
      source: "agenda",
    }];
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("lid-neg-msg", {
      sender: PHONE,
      content: { conversation: "oi" },
    }));
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.getLidCalls.filter((phone) => phone === contactPhone)).toHaveLength(1);
    const calls = ctx.wuz.getLidCalls.length;
    await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(ctx.wuz.getLidCalls).toHaveLength(calls);
  });

  it("troca @dígitos aceitando a variação do nono dígito brasileiro e exige que o extra seja 9", () => {
    const cache = new IdentityCache();
    cache.rememberName("u", PHONE, "Ana", NAME_RANK_AGENDA);
    const withNinth = cache.applyMentions("u", {
      text: "Oi @551199999999",
      mentionJids: [PHONE],
    });
    expect(withNinth.text).toBe("Oi @Ana");

    cache.rememberName("u", "5511888888888@s.whatsapp.net", "Bruno", NAME_RANK_AGENDA);
    const extraNotNine = cache.applyMentions("u", {
      text: "Oi @551188888888",
      mentionJids: ["5511888888888@s.whatsapp.net"],
    });
    expect(extraNotNine.text).toBe("Oi @551188888888");
    const notMentioned = cache.applyMentions("u", {
      text: "Oi",
      mentionJids: ["5511888888888@s.whatsapp.net"],
      ownerPhone: "551188888888",
    });
    expect(notMentioned.mentionsMe).toBe(false);
    const mentioned = cache.applyMentions("u", {
      text: "Oi",
      mentionJids: [PHONE],
      ownerPhone: "551199999999",
    });
    expect(mentioned.mentionsMe).toBe(true);
  });

  it("mensagem enviada pela conta com senderJid me não expõe o telefone em from_id", async () => {
    const user = await seedConnected("me-fromid@example.com");
    const dm = "5511977776666@s.whatsapp.net";
    await ctx.store.ingestParsed(user.id, {
      waId: "me-g",
      chatJid: GROUP,
      senderJid: "me",
      senderName: "Você",
      fromMe: true,
      isGroup: true,
      kind: "text",
      text: "no grupo",
      sentAt: new Date(),
      media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "me-dm",
      chatJid: dm,
      senderJid: "me",
      senderName: "Você",
      fromMe: true,
      isGroup: false,
      kind: "text",
      text: "direto",
      sentAt: new Date(),
      media: null,
    });
    const groupMessages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    const dmMessages = await ctx.store.listMessages(user.id, dm, 10, false);
    expect(groupMessages[0]).toMatchObject({ from: "Você" });
    expect(groupMessages[0]).not.toHaveProperty("from_id");
    expect(dmMessages[0]).toMatchObject({ from: "Você" });
    expect(dmMessages[0]).not.toHaveProperty("from_id");
    expect(JSON.stringify([groupMessages, dmMessages])).not.toContain(OWNER_PHONE);
  });

  it("heurística de 80% ignora participantes sem JID e deduplica telefone/LID da mesma pessoa", async () => {
    const user = await seedConnected("heur-dup@example.com");
    const participants = [
      { phoneJid: `${OWNER_PHONE}@s.whatsapp.net`, lidJid: OWNER_LID, displayName: null },
      { phoneJid: PHONE, lidJid: LID, displayName: "Ana" },
      { phoneJid: PHONE_2, lidJid: "555500000000001@lid", displayName: null },
      { phoneJid: "5511777777777@s.whatsapp.net", lidJid: "555500000000002@lid", displayName: null },
      { phoneJid: "5511666666666@s.whatsapp.net", lidJid: "555500000000003@lid", displayName: null },
      // Duplicata da mesma pessoa (só telefone/só LID com o mesmo nome) e entrada sem JID.
      { phoneJid: PHONE, lidJid: null, displayName: "Ana" },
      { phoneJid: null, lidJid: "777700000000004@lid", displayName: "Ana" },
      { phoneJid: null, lidJid: null, displayName: null },
    ];
    ctx.wuz.groupInfos.set(GROUP, { jid: GROUP, name: "Grupo", participants });
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("heur-dup-msg", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "mencionando" } },
      contextInfo: {
        mentionedJID: [
          `${OWNER_PHONE}@s.whatsapp.net`,
          LID,
          PHONE_2,
          "5511777777777@s.whatsapp.net",
        ],
      },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]).toMatchObject({ mentions_all: true, mentions_me: false });
  });

  it("groupSubject sanitizado inválido não volta cru em mentions", async () => {
    const user = await seedConnected("group-subject@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveGroupEvent("gm-invalid", {
      sender: PHONE,
      content: { extendedTextMessage: { text: "menção inválida" } },
      contextInfo: {
        groupMentions: [{ groupJID: "120363999999999999@g.us", groupSubject: "123456@g.us" }],
      },
    }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.mentions ?? []).not.toContain("123456@g.us");
    expect(messages[0]?.mentions_all).toBe(false);
  });

  it("IsGroupMentioned/groupMentionedMessage é registrado, lê o conteúdo e não liga mentions_all", async () => {
    const user = await seedConnected("group-mentioned@example.com");
    const parsed = parseMessageEvent({
      Info: {
        ID: "igm-parse",
        Chat: GROUP,
        Sender: LID,
        IsGroup: true,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
      IsGroupMentioned: true,
      Message: {
        groupMentionedMessage: {
          message: { extendedTextMessage: { text: "veja o grupo" } },
        },
      },
    });
    expect(parsed).toMatchObject({ kind: "text", text: "veja o grupo", groupMentioned: true });
    expect(parsed?.mentionAllHint).toBeUndefined();

    const timestamp = new Date().toISOString();
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "igm-flag",
        Chat: GROUP,
        Sender: PHONE,
        IsGroup: true,
        IsFromMe: false,
        PushName: "Ana",
        Timestamp: timestamp,
      },
      IsGroupMentioned: true,
      Message: { conversation: "conteúdo normal" },
    });
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "igm-wrap",
        Chat: GROUP,
        Sender: PHONE,
        IsGroup: true,
        IsFromMe: false,
        PushName: "Ana",
        Timestamp: timestamp,
      },
      Message: {
        groupMentionedMessage: {
          message: { extendedTextMessage: { text: "dentro do wrapper" } },
        },
      },
    });
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "igm-group",
        Chat: GROUP,
        Sender: PHONE,
        IsGroup: true,
        IsFromMe: false,
        PushName: "Ana",
        Timestamp: timestamp,
      },
      IsGroupMentioned: true,
      Message: {
        extendedTextMessage: {
          text: "outro grupo",
          contextInfo: {
            groupMentions: [{ groupJID: "120363999999999999@g.us", groupSubject: "Outro grupo" }],
          },
        },
      },
    });
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    const byId = new Map(messages.map((m) => [String(m.id), m]));
    expect(byId.get("igm-flag")).toMatchObject({
      text: "conteúdo normal",
      mentions_all: false,
      readable: true,
    });
    expect(byId.get("igm-wrap")).toMatchObject({
      text: "dentro do wrapper",
      mentions_all: false,
      readable: true,
    });
    expect(byId.get("igm-group")).toMatchObject({ mentions_all: false, readable: true });
    expect(byId.get("igm-group")?.mentions).toContain("Outro grupo");
  });
});
