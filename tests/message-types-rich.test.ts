import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseHistorySyncEvent, parseMessageEvent } from "../src/events.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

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
  await ctx.db.close();
});

async function seedConnected(email: string, phone = "5511999999999") {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, phone);
  await ctx.db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  return user;
}

function liveEvent(
  id: string,
  content: Record<string, unknown>,
  opts: { chat?: string; isGroup?: boolean; sender?: string; pushName?: string } = {},
) {
  const chat = opts.chat ?? LIA;
  return {
    Info: {
      ID: id,
      Chat: chat,
      Sender: opts.sender ?? chat,
      IsGroup: opts.isGroup ?? chat.endsWith("@g.us"),
      IsFromMe: false,
      PushName: opts.pushName ?? "Lia",
      Timestamp: new Date().toISOString(),
    },
    Message: content,
  };
}

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, content: Record<string, unknown>) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id },
      messageTimestamp: secsAgo(1),
      message: content,
    },
  };
}

function sync(conversations: unknown[]) {
  return { Data: { syncType: 3, conversations } };
}

function sha256B64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

const VCardMaria = "BEGIN:VCARD\nVERSION:3.0\nFN:Maria\nTEL;type=CELL:+5511999999999\nEND:VCARD";
const VCardAna = "BEGIN:VCARD\nFN:Ana\nTEL;type=CELL:+5511999999999\nEND:VCARD";
const VCardBruno = "BEGIN:VCARD\nFN:Bruno\nTEL;type=CELL:+5511888888888\nEND:VCARD";

describe("tipos ricos ao vivo", () => {
  it("contato e contactsArray extraem nome e telefone do vCard", () => {
    expect(parseMessageEvent(liveEvent("ct", {
      contactMessage: { displayName: "Maria", vcard: VCardMaria },
    }))).toMatchObject({
      kind: "contact",
      text: "[contato: Maria, +55 11 99999-9999]",
      readable: true,
    });

    expect(parseMessageEvent(liveEvent("cta", {
      contactsArrayMessage: {
        displayName: "Equipe",
        contacts: [
          { displayName: "Ana", vcard: VCardAna },
          { displayName: "Bruno", vcard: VCardBruno },
        ],
      },
    }))).toMatchObject({
      kind: "contact",
      text: "[contatos: Equipe — Ana (+55 11 99999-9999), Bruno (+55 11 88888-8888)]",
    });
  });

  it("localização e localização ao vivo trazem endereço, coordenadas e link do Maps", () => {
    expect(parseMessageEvent(liveEvent("loc", {
      locationMessage: {
        name: "Café Central",
        address: "Rua das Flores, 10",
        degreesLatitude: -23.5,
        degreesLongitude: "-46.6",
      },
    }))).toMatchObject({
      kind: "location",
      text: "[localização: Café Central — Rua das Flores, 10 — -23.5, -46.6 — https://maps.google.com/?q=-23.5,-46.6]",
    });

    expect(parseMessageEvent(liveEvent("live", {
      liveLocationMessage: {
        caption: "a caminho",
        degreesLatitude: -23.5,
        degreesLongitude: -46.6,
      },
    }))).toMatchObject({
      kind: "location",
      text: "[localização ao vivo: a caminho — -23.5, -46.6 — https://maps.google.com/?q=-23.5,-46.6]",
    });
  });

  it("extendedText agrega title/description/matchedText sem duplicar e não cai em unsupported", () => {
    expect(parseMessageEvent(liveEvent("ext", {
      extendedTextMessage: {
        text: "Veja",
        title: "Site",
        description: "Descrição",
        matchedText: "https://x.example",
      },
    }))).toMatchObject({
      kind: "text",
      text: "Veja — Site — Descrição — https://x.example",
    });

    const repeat = parseMessageEvent(liveEvent("ext2", {
      extendedTextMessage: {
        text: "Acesse https://x.example",
        matchedText: "https://x.example",
      },
    }));
    expect(repeat?.text).toBe("Acesse https://x.example");

    expect(parseMessageEvent(liveEvent("ext3", {
      extendedTextMessage: { matchedText: "https://so-link.example" },
    }))).toMatchObject({ kind: "text", text: "https://so-link.example" });
  });

  it("evento traz nome, data, local, descrição e sufixo de cancelado", () => {
    const parsed = parseMessageEvent(liveEvent("ev", {
      eventMessage: {
        name: "Reunião",
        startTime: 1_700_000_000,
        description: "Confirmar presença",
        location: { name: "Sala 1", address: "Rua A" },
      },
    }));
    expect(parsed).toMatchObject({ kind: "event" });
    expect(parsed?.text).toContain("[evento] Reunião — ");
    expect(parsed?.text).toMatch(/\d{2}\/\d{2}\/\d{4}/);
    expect(parsed?.text).toContain("Sala 1 — Rua A");
    expect(parsed?.text).toContain("Confirmar presença");
    expect(parsed?.text).not.toContain("cancelado");

    const canceled = parseMessageEvent(liveEvent("ev2", {
      eventMessage: { name: "Reunião", startTime: 1_700_000_000, isCanceled: true },
    }));
    expect(canceled?.text.endsWith(" (cancelado)")).toBe(true);
  });

  it("convite de grupo não expõe inviteCode nem miniatura", () => {
    const parsed = parseMessageEvent(liveEvent("inv", {
      groupInviteMessage: {
        groupName: "Projeto",
        caption: "Entrar no grupo",
        inviteCode: "SEGREDO123",
        jpegThumbnail: "AAAA",
      },
    }));
    expect(parsed?.kind).toBe("text");
    expect(parsed?.text).toBe("[convite de grupo: Projeto — Entrar no grupo]");
    expect(parsed?.text).not.toContain("SEGREDO123");
    expect(parsed?.text).not.toContain("AAAA");
  });

  it("respostas de botão/lista/template/interactive cobrem o formato Go e o achatado", () => {
    expect(parseMessageEvent(liveEvent("btn-go", {
      buttonsResponseMessage: { Response: { SelectedDisplayText: "Sim" } },
    }))).toMatchObject({ kind: "text", text: "Sim" });
    expect(parseMessageEvent(liveEvent("btn-flat", {
      buttonsResponseMessage: { selectedDisplayText: "Sim" },
    }))).toMatchObject({ kind: "text", text: "Sim" });

    expect(parseMessageEvent(liveEvent("list", {
      listResponseMessage: { singleSelectReply: { selectedRowID: "linha-1" } },
    }))).toMatchObject({ kind: "text", text: "linha-1" });

    expect(parseMessageEvent(liveEvent("tpl", {
      templateButtonReplyMessage: { selectedDisplayText: "Confirmar" },
    }))).toMatchObject({ kind: "text", text: "Confirmar" });

    expect(parseMessageEvent(liveEvent("int", {
      interactiveResponseMessage: { body: { text: "Escolhi" } },
    }))).toMatchObject({ kind: "text", text: "Escolhi" });

    expect(parseMessageEvent(liveEvent("int-native", {
      interactiveResponseMessage: {
        body: { text: "" },
        nativeFlowResponseMessage: { name: "quick_reply" },
      },
    }))).toMatchObject({ kind: "text", text: "quick_reply" });

    expect(parseMessageEvent(liveEvent("btn-empty", {
      buttonsResponseMessage: {},
    }))).toMatchObject({ kind: "text", text: "[resposta de botão]" });
  });

  it("corpo de botões/lista/template/interactive não regride para unsupported", () => {
    expect(parseMessageEvent(liveEvent("bmsg", { buttonsMessage: { contentText: "Escolha uma opção" } })))
      .toMatchObject({ kind: "text", text: "Escolha uma opção" });
    expect(parseMessageEvent(liveEvent("lmsg", { listMessage: { title: "Menu", description: "Itens" } })))
      .toMatchObject({ kind: "text", text: "Itens" });
    expect(parseMessageEvent(liveEvent("tmsg", {
      templateMessage: { hydratedTemplate: { hydratedContentText: "Conteúdo do template" } },
    }))).toMatchObject({ kind: "text", text: "Conteúdo do template" });
    expect(parseMessageEvent(liveEvent("imsg", { interactiveMessage: { body: { text: "Corpo interativo" } } })))
      .toMatchObject({ kind: "text", text: "Corpo interativo" });
  });

  it("álbum com contagem e chamada com tipo/resultado/duração", () => {
    expect(parseMessageEvent(liveEvent("alb", {
      albumMessage: { expectedImageCount: 2 },
    }))).toMatchObject({
      kind: "other",
      text: "[álbum — o Zapiro não consegue ler (2 imagens, 0 vídeos)]",
      readable: false,
      unsupported: false,
    });

    // Perdida não recebe duração; conectada recebe.
    expect(parseMessageEvent(liveEvent("call1", {
      callLogMesssage: { isVideo: true, callOutcome: 1, durationSecs: 65 },
    }))).toMatchObject({ kind: "call", text: "[chamada de vídeo perdida]" });
    expect(parseMessageEvent(liveEvent("call2", {
      callLogMessage: { isVideo: false, callOutcome: "CONNECTED", durationSecs: 65 },
    }))).toMatchObject({ kind: "call", text: "[chamada de voz, 1 min 5 s]" });
    expect(parseMessageEvent(liveEvent("call3", {
      callLogMesssage: {},
    }))).toMatchObject({ kind: "call", text: "[chamada]" });
  });

  it("Info com JID em objeto {User, Server} ainda parseia", () => {
    const parsed = parseMessageEvent({
      Info: {
        ID: "obj-1",
        Chat: { User: "5511911111111", Server: "s.whatsapp.net" },
        Sender: { User: "5511911111111", Server: "s.whatsapp.net" },
        IsGroup: false,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
      Message: { conversation: "objeto" },
    });
    expect(parsed).toMatchObject({ chatJid: LIA, senderJid: LIA, kind: "text", text: "objeto" });
  });
});

describe("HistorySync com os mesmos tipos ricos", () => {
  it("contato, localização, enquete e chamada em camelCase", () => {
    const parsed = parseHistorySyncEvent(sync([{ ID: LIA, messages: [
      hmsg("hc", LIA, { contactMessage: { displayName: "Maria", vcard: VCardMaria } }),
      hmsg("hl", LIA, {
        locationMessage: {
          name: "Café Central",
          address: "Rua das Flores, 10",
          degreesLatitude: -23.5,
          degreesLongitude: -46.6,
        },
      }),
      hmsg("hp", LIA, { pollCreationMessageV3: { name: "Qual?", options: [{ optionName: "A" }, { optionName: "B" }] } }),
      hmsg("hcall", LIA, { callLogMesssage: { isVideo: true, callOutcome: 1, durationSecs: 65 } }),
    ] }]));
    const byId = new Map(parsed.messages.map((m) => [m.waId, m]));
    expect(byId.get("hc")).toMatchObject({ kind: "contact", text: "[contato: Maria, +55 11 99999-9999]" });
    expect(byId.get("hl")).toMatchObject({
      kind: "location",
      text: "[localização: Café Central — Rua das Flores, 10 — -23.5, -46.6 — https://maps.google.com/?q=-23.5,-46.6]",
    });
    expect(byId.get("hp")).toMatchObject({
      kind: "poll",
      text: "[enquete] Qual? — opções: A, B",
      pollOptions: ["A", "B"],
    });
    expect(byId.get("hcall")).toMatchObject({ kind: "call", text: "[chamada de vídeo perdida]" });
  });
});

describe("votos de enquete no Store", () => {
  it("casa hashes SHA-256 e selectedOptions, substitui voto do mesmo remetente e renderiza nomes", async () => {
    const user = await seedConnected("votos@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("poll-1", {
      pollCreationMessageV3: { name: "Qual?", options: [{ optionName: "A" }, { optionName: "B" }] },
    }, { chat: GROUP, isGroup: true, sender: "5511911111111@s.whatsapp.net", pushName: "Ana" }));

    expect((await ctx.store.findSyncAnchor(user.id, GROUP))?.waId).toBe("poll-1");

    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "vote-1",
        Chat: GROUP,
        IsGroup: true,
        IsFromMe: false,
        Sender: "5511922222222@s.whatsapp.net",
        PushName: "Bruno",
        Timestamp: new Date().toISOString(),
      },
      Message: { pollUpdateMessage: { pollCreationMessageKey: { ID: "poll-1" } } },
      pollVote: {
        pollCreationMsgID: "poll-1",
        selectedOptions: [],
        selectedHashesB64: [sha256B64("A")],
      },
    });
    let messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.kind).toBe("poll");
    expect(messages[0]?.text).toBe("[enquete] Qual? — opções: A, B — votos: Bruno: A");
    expect((await ctx.store.findSyncAnchor(user.id, GROUP))?.waId).toBe("poll-1");

    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "vote-2",
        Chat: GROUP,
        IsGroup: true,
        IsFromMe: false,
        Sender: "5511933333333@s.whatsapp.net",
        PushName: "Carla",
        Timestamp: new Date().toISOString(),
      },
      Message: { pollUpdateMessage: { pollCreationMessageKey: { ID: "poll-1" } } },
      pollVote: {
        pollCreationMsgID: "poll-1",
        selectedOptions: ["B"],
        selectedHashesB64: [],
      },
    });
    messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toContain("Bruno: A; Carla: B");

    // Mesmo remetente substitui o voto anterior.
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "vote-3",
        Chat: GROUP,
        IsGroup: true,
        IsFromMe: false,
        Sender: "5511922222222@s.whatsapp.net",
        PushName: "Bruno",
        Timestamp: new Date().toISOString(),
      },
      Message: { pollUpdateMessage: { pollCreationMessageKey: { ID: "poll-1" } } },
      pollVote: { pollCreationMsgID: "poll-1", selectedOptions: ["B"], selectedHashesB64: [] },
    });
    messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]?.text).toBe("[enquete] Qual? — opções: A, B — votos: Bruno: B; Carla: B");
  });

  it("voto sem enquete no cache não cria chat nem âncora", async () => {
    const user = await seedConnected("voto-solto@example.com");
    await ctx.store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "vote-lost",
        Chat: BOB,
        IsGroup: false,
        IsFromMe: false,
        Sender: BOB,
        PushName: "Bob",
        Timestamp: new Date().toISOString(),
      },
      Message: { pollUpdateMessage: { pollCreationMessageKey: { ID: "nao-existe" } } },
      pollVote: { pollCreationMsgID: "nao-existe", selectedOptions: ["A"], selectedHashesB64: [] },
    });
    expect(await ctx.store.getChat(user.id, BOB)).toBeNull();
    expect(await ctx.cache.listChat(user.id, ctx.store.jidHash(BOB), 10)).toEqual([]);
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(BOB))).toBeNull();
  });
});
