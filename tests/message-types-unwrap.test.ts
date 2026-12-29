import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { decryptText, sha256Hex } from "../src/crypto.js";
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

interface Ctx { db: Db; store: Store; wuz: FakeWuzapi; cache: MemoryMessageCache }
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

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  return user;
}

function liveEvent(
  id: string,
  content: Record<string, unknown>,
  opts: { chat?: string; info?: Record<string, unknown>; event?: Record<string, unknown> } = {},
) {
  return {
    Info: {
      ID: id,
      Chat: opts.chat ?? LIA,
      Sender: opts.chat ?? LIA,
      IsGroup: false,
      IsFromMe: false,
      PushName: "Lia",
      Timestamp: new Date().toISOString(),
      ...opts.info,
    },
    Message: content,
    ...opts.event,
  };
}

function secsAgo(hours: number, now = Date.now()): number {
  return Math.floor((now - hours * HOUR) / 1000);
}

function hmsg(id: string, chat: string, opts: { content?: Record<string, unknown>; hoursAgo?: number } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id },
      messageTimestamp: secsAgo(opts.hoursAgo ?? 1),
      pushName: "Lia",
      message: opts.content ?? { conversation: "texto " + id },
    },
  };
}

function sync(conversations: unknown[], syncType: number | string = 3) {
  return { Data: { syncType, conversations } };
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 500);
  return entries.map((e) => e.waId).sort();
}

describe("unwrapMessage no parser ao vivo", () => {
  it("desembrulha ephemeralMessage com texto", () => {
    const parsed = parseMessageEvent(liveEvent("eph", {
      ephemeralMessage: { message: { extendedTextMessage: { text: "texto efêmero" } } },
    }));
    expect(parsed).toMatchObject({ kind: "text", text: "texto efêmero" });
  });

  it("desembrulha deviceSentMessage", () => {
    const parsed = parseMessageEvent(liveEvent("ds", {
      deviceSentMessage: { destinationJID: BOB, message: { conversation: "enviada de outro aparelho" } },
    }));
    expect(parsed).toMatchObject({ kind: "text", text: "enviada de outro aparelho" });
  });

  it("desembrulha viewOnceMessageV2 de imagem preservando legenda", () => {
    const parsed = parseMessageEvent(liveEvent("vo", {
      viewOnceMessageV2: { message: { imageMessage: { caption: "foto única", mediaKey: "k" } } },
    }));
    expect(parsed).toMatchObject({
      kind: "image",
      text: "[imagem — o Zapiro não consegue ler; legenda: foto única]",
    });
    expect(parsed?.media).toEqual({ mediaKey: "k" });
    expect(parsed?.text).toContain("foto única");
  });

  it("texto de grupo dentro de wrappers vira texto e não other", () => {
    for (const wrapper of [
      "associatedChildMessage",
      "botForwardedMessage",
      "groupMentionedMessage",
      "lottieStickerMessage",
      "spoilerMessage",
      "botInvokeMessage",
      "audioStickerMessage",
      "documentWithCaptionMessage",
    ]) {
      const parsed = parseMessageEvent(liveEvent("w-" + wrapper, {
        [wrapper]: { message: { conversation: "dentro de " + wrapper } },
      }, { chat: "120363000000000001@g.us", info: { IsGroup: true, Sender: BOB } }));
      expect(parsed).toMatchObject({ kind: "text", text: "dentro de " + wrapper });
    }
  });

  it("formata tipos conhecidos: figurinha, contato, localização, enquete, evento, chamada e botões", () => {
    expect(parseMessageEvent(liveEvent("st", { stickerMessage: { mimetype: "image/webp" } })))
      .toMatchObject({ kind: "sticker", text: "[figurinha — o Zapiro não consegue ler]" });
    expect(parseMessageEvent(liveEvent("ct", { contactMessage: { displayName: "Maria" } })))
      .toMatchObject({ kind: "contact", text: "[contato: Maria]" });
    expect(parseMessageEvent(liveEvent("cta", { contactsArrayMessage: { displayName: "Equipe" } })))
      .toMatchObject({ kind: "contact", text: "[contato: Equipe]" });
    expect(parseMessageEvent(liveEvent("loc", { locationMessage: { name: "Café Central", degreesLatitude: -23.5, degreesLongitude: -46.6 } })))
      .toMatchObject({
        kind: "location",
        text: "[localização: Café Central — -23.5, -46.6 — https://maps.google.com/?q=-23.5,-46.6]",
      });
    expect(parseMessageEvent(liveEvent("loc2", { locationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6 } })))
      .toMatchObject({
        kind: "location",
        text: "[localização: -23.5, -46.6 — https://maps.google.com/?q=-23.5,-46.6]",
      });
    expect(parseMessageEvent(liveEvent("live", { liveLocationMessage: { caption: "a caminho" } })))
      .toMatchObject({ kind: "location", text: "[localização ao vivo: a caminho]" });
    expect(parseMessageEvent(liveEvent("poll", {
      pollCreationMessageV3: { name: "Qual?", options: [{ optionName: "A" }, { optionName: "B" }] },
    }))).toMatchObject({ kind: "poll", text: "[enquete] Qual? — opções: A, B" });
    const event = parseMessageEvent(liveEvent("ev", {
      eventMessage: { name: "Reunião", startTime: 1_700_000_000 },
    }));
    expect(event).toMatchObject({ kind: "event" });
    expect(event?.text).toContain("[evento] Reunião — ");
    expect(event?.text).toMatch(/\d{2}\/\d{2}\/\d{4}/);
    expect(parseMessageEvent(liveEvent("call", { callLogMesssage: { isVideo: false } })))
      .toMatchObject({ kind: "call", text: "[chamada de voz]" });
    expect(parseMessageEvent(liveEvent("btn", { buttonsResponseMessage: { selectedDisplayText: "Sim" } })))
      .toMatchObject({ kind: "text", text: "Sim" });
    expect(parseMessageEvent(liveEvent("list", { listResponseMessage: { title: "Opção 1" } })))
      .toMatchObject({ kind: "text", text: "Opção 1" });
    expect(parseMessageEvent(liveEvent("ptv", { ptvMessage: { caption: "vídeo rápido" } })))
      .toMatchObject({
        kind: "video",
        text: "[vídeo circular — o Zapiro não consegue ler; legenda: vídeo rápido]",
      });
  });
});

describe("descarte e edições no Store", () => {
  it("descarta reação ao vivo sem criar conversa, cache ou âncora", async () => {
    const user = await seedConnected("reacao@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("r1", { reactionMessage: { text: "👍", key: { ID: "orig" } } }));
    expect(await ctx.store.getChat(user.id, LIA)).toBeNull();
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(LIA))).toBeNull();
  });

  it("descarta protocolo/peer e HistorySync descarta reações/protocolos", async () => {
    const user = await seedConnected("peer@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("p1", { conversation: "protocolo interno" }, {
      info: { Category: "peer" },
    }));
    expect(await ctx.store.getChat(user.id, LIA)).toBeNull();
    expect(await cachedIds(user.id, LIA)).toEqual([]);

    const parsed = parseHistorySyncEvent(sync([{ ID: LIA, messages: [
      hmsg("ok", LIA),
      hmsg("react", LIA, { content: { reactionMessage: { text: "👍" } } }),
      hmsg("proto", LIA, { content: { protocolMessage: { type: 2, key: { ID: "x" } } } }),
      hmsg("ctx", LIA, { content: { messageContextInfo: {} } }),
      hmsg("skdm", LIA, { content: { senderKeyDistributionMessage: { groupID: "g" } } }),
    ] }]));
    expect(parsed.messages.map((m) => m.waId)).toEqual(["ok"]);
  });

  it("edição atualiza a original no cache preservando sentAt/expiração e não cria nova entrada", async () => {
    const user = await seedConnected("edicao@example.com");
    const sentAt = new Date(Date.now() - 2 * HOUR);
    await ctx.store.ingestParsed(user.id, {
      waId: "orig-1", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "text", text: "texto antigo", sentAt, media: null,
    });
    const before = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "orig-1");
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("edit-event", {
      protocolMessage: {
        type: "MESSAGE_EDIT",
        key: { ID: "orig-1" },
        editedMessage: { conversation: "texto novo" },
      },
    }));
    expect(await cachedIds(user.id, LIA)).toEqual(["orig-1"]);
    const after = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "orig-1");
    expect(after?.sentAtMs).toBe(before?.sentAtMs);
    expect(after?.expiresAtMs).toBe(before?.expiresAtMs);
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: "orig-1", text: "texto novo", sent_at: sentAt.toISOString() });
  });

  it("edição também aceita IsEdit=true com Info.EditTargetID e fallback editado com ID original", async () => {
    const user = await seedConnected("edicao2@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "seed", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "text", text: "oi", sentAt: new Date(Date.now() - HOUR), media: null,
    });
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("novo-id", { conversation: "editada direto" }, {
      info: { EditTargetID: "orig-x" },
      event: { IsEdit: true },
    }));
    expect(await cachedIds(user.id, LIA)).toEqual(["orig-x", "seed"]);
    const msgs = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(msgs.find((m) => m.id === "orig-x")?.text).toBe("editada direto (editada)");

    // Não vira âncora quando é só cópia editada.
    await ctx.store.ingestParsed(user.id, {
      waId: "base", chatJid: BOB, senderJid: BOB, senderName: "Bob", fromMe: false, isGroup: false,
      kind: "text", text: "base", sentAt: new Date(Date.now() - 3 * HOUR), media: null,
    });
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("edit-only", {
      protocolMessage: { type: 14, key: { ID: "orig-only" }, editedMessage: { conversation: "só edição" } },
    }, { chat: BOB }));
    const anchor = await ctx.store.findSyncAnchor(user.id, BOB);
    expect(anchor?.waId).toBe("base");
  });

  it("protocolo REVOKE marca a original como apagada sem criar nova entrada", async () => {
    const user = await seedConnected("revoke@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "orig-r", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "text", text: "texto vivo", sentAt: new Date(Date.now() - HOUR), media: null,
    });
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("rev-event", {
      protocolMessage: { type: 0, key: { ID: "orig-r" } },
    }));
    expect(await cachedIds(user.id, LIA)).toEqual(["orig-r"]);
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages[0]?.text).toBe("[mensagem apagada]");
  });

  it("REVOKE com type omitido apaga a original e áudio revogado não é transcrito", async () => {
    const user = await seedConnected("revoke-omit@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "orig-audio", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "audio", text: "[áudio]", sentAt: new Date(Date.now() - HOUR),
      media: { mediaKey: "k", mimetype: "audio/ogg", url: "https://example.invalid/a.ogg" },
    });
    // type ausente/null/"" é o default REVOKE (0) do proto.
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("rev-omit", {
      protocolMessage: { key: { ID: "orig-audio" } },
    }));
    expect(await cachedIds(user.id, LIA)).toEqual(["orig-audio"]);
    const entry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "orig-audio");
    const payload = JSON.parse(decryptText(ctx.store.config.messageEncryptionKey, entry!.payload)) as Record<string, unknown>;
    expect(payload).toMatchObject({ kind: "other", text: "[mensagem apagada]", media: null });
    const messages = await ctx.store.listMessages(user.id, LIA, 10, true);
    expect(messages[0]).toMatchObject({ id: "orig-audio", kind: "other", text: "[mensagem apagada]" });
    expect(ctx.wuz.downloads).toBe(0);
  });

  it("Info.Edit 7/8 com alvo em protocolMessage.key.id trata como revogação", async () => {
    const user = await seedConnected("revoke-editattr@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "orig-attr", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "text", text: "viva", sentAt: new Date(Date.now() - HOUR), media: null,
    });
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("rev-attr", {
      protocolMessage: { type: 2, key: { ID: "orig-attr" } },
    }, { info: { Edit: "8" } }));
    expect(await cachedIds(user.id, LIA)).toEqual(["orig-attr"]);
    expect((await ctx.store.listMessages(user.id, LIA, 10, false))[0]?.text).toBe("[mensagem apagada]");
  });

  it("REVOKE no HistorySync marca a original no cache sem gravar o evento como mensagem", async () => {
    const user = await seedConnected("revoke-hist@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "orig-hist", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "audio", text: "[áudio]", sentAt: new Date(Date.now() - 2 * HOUR),
      media: { mediaKey: "k2", mimetype: "audio/ogg" },
    });
    const parsed = parseHistorySyncEvent(sync([{ ID: LIA, messages: [
      hmsg("revoke-event", LIA, { content: { protocolMessage: { key: { ID: "orig-hist" } } } }),
    ] }]));
    expect(parsed.messages).toEqual([
      expect.objectContaining({
        waId: "revoke-event",
        kind: "other",
        text: "[mensagem apagada]",
        media: null,
        revokeTargetId: "orig-hist",
      }),
    ]);
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [
      hmsg("revoke-event", LIA, { content: { protocolMessage: { key: { ID: "orig-hist" } } } }),
    ] }]));
    expect(await cachedIds(user.id, LIA)).toEqual(["orig-hist"]);
    const messages = await ctx.store.listMessages(user.id, LIA, 10, true);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: "orig-hist", kind: "other", text: "[mensagem apagada]" });
    expect(ctx.wuz.downloads).toBe(0);
  });

  it("editedMessage sem alvo conhecido é gravado como conteúdo normal com sufixo (editada)", async () => {
    const user = await seedConnected("edited-no-target@example.com");
    const parsed = parseMessageEvent(liveEvent("edit-sem-alvo", {
      editedMessage: { message: { conversation: "texto novo" } },
    }));
    expect(parsed).toMatchObject({
      waId: "edit-sem-alvo",
      kind: "text",
      text: "texto novo (editada)",
      edited: true,
    });
    expect(parsed?.editTargetId).toBeUndefined();

    await ctx.store.ingestWebhookEvent(user.id, liveEvent("edit-sem-alvo", {
      editedMessage: { message: { conversation: "texto novo" } },
    }));
    expect(await cachedIds(user.id, LIA)).toEqual(["edit-sem-alvo"]);
    expect(await ctx.store.getChat(user.id, LIA)).not.toBeNull();
    expect((await ctx.store.listMessages(user.id, LIA, 10, false))[0]).toMatchObject({
      id: "edit-sem-alvo",
      text: "texto novo (editada)",
    });
    expect(await ctx.store.findSyncAnchor(user.id, LIA)).toMatchObject({ waId: "edit-sem-alvo", source: "cache" });
  });

  it("editedMessage sem alvo além da retenção entra pelo fluxo do sync sob demanda", async () => {
    const user = await seedConnected("edited-old@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [hmsg("anchor-old", LIA, { hoursAgo: 2 })] }]));
    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(user.id, sync([{ ID: LIA, messages: [
        hmsg("edit-old", LIA, {
          hoursAgo: 72,
          content: { editedMessage: { message: { conversation: "antiga editada" } } },
        }),
      ] }], "ON_DEMAND"));
    };
    const result = await ctx.store.syncChatHistory(user.id, LIA, 50, 1000);
    expect(result.status).toBe("synced");
    expect(await cachedIds(user.id, LIA)).toContain("edit-old");
    const msgs = await ctx.store.listMessages(user.id, LIA, 20, false);
    expect(msgs.find((m) => m.id === "edit-old")?.text).toBe("antiga editada (editada)");
  });

  it("before_message_id ausente no cache usa a âncora padrão e informa com note", async () => {
    const user = await seedConnected("missing-before@example.com");
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("anchor-live", { conversation: "oi" }));
    ctx.wuz.onHistoryRequest = async () => {
      await ctx.store.ingestHistorySyncEvent(user.id, sync([], "ON_DEMAND"));
    };
    const result = await ctx.store.syncChatHistory(user.id, LIA, 50, 1000, "id-inexistente");
    expect(result.status).toBe("synced");
    expect(ctx.wuz.historyRequests[0]?.oldestMsgId).toBe("anchor-live");
    expect(result.status === "synced" ? result.note : "").toMatch(/não foi encontrado no cache/);
    expect(result.status === "synced" ? result.note : "").toMatch(/âncora padrão/);
  });
});

describe("âncora e detecção de lacuna", () => {
  it("ignora entradas antigas kind other/[mensagem] ao escolher a âncora", async () => {
    const user = await seedConnected("anchor@example.com");
    const now = Date.now();
    await ctx.store.ingestParsed(user.id, {
      waId: "old-reaction", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "other", text: "[mensagem]", sentAt: new Date(now - 5 * HOUR), media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "real-old", chatJid: LIA, senderJid: LIA, senderName: "Lia", fromMe: false, isGroup: false,
      kind: "text", text: "mensagem real", sentAt: new Date(now - 2 * HOUR), media: null,
    });
    const anchor = await ctx.store.findSyncAnchor(user.id, LIA);
    expect(anchor).toMatchObject({ waId: "real-old", source: "cache" });
  });

  it("detecta lacuna, avisa com note e reutiliza a âncora na chamada seguinte; aceita before_message_id", async () => {
    const user = await seedConnected("gap@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("anchor", LIA, { hoursAgo: 2 })] },
    ]));

    const requests: string[] = [];
    ctx.wuz.onHistoryRequest = async (input) => {
      requests.push(input.oldestMsgId);
      await ctx.store.ingestHistorySyncEvent(user.id, sync([
        { ID: LIA, messages: [hmsg("ancient", LIA, { hoursAgo: 20 })] },
      ], "ON_DEMAND"));
    };

    const first = await ctx.store.syncChatHistory(user.id, LIA, 50, 1000);
    expect(first.status).toBe("synced");
    expect(requests).toEqual(["anchor"]);
    expect(first.status === "synced" ? first.note : "").toMatch(/lacuna/i);
    expect(first.status === "synced" ? first.gapDetected : false).toBe(true);

    ctx.wuz.onHistoryRequest = async (input) => {
      requests.push(input.oldestMsgId);
      await ctx.store.ingestHistorySyncEvent(user.id, sync([
        { ID: LIA, messages: [hmsg("older", LIA, { hoursAgo: 30 })] },
      ], "ON_DEMAND"));
    };
    const second = await ctx.store.syncChatHistory(user.id, LIA, 50, 1000);
    expect(second.status).toBe("synced");
    // A mensagem antiga importada ("ancient") não virou a nova âncora.
    expect(requests).toEqual(["anchor", "anchor"]);

    ctx.wuz.onHistoryRequest = async (input) => {
      requests.push(input.oldestMsgId);
      await ctx.store.ingestHistorySyncEvent(user.id, sync([], "ON_DEMAND"));
    };
    await ctx.store.syncChatHistory(user.id, LIA, 50, 1000, "older");
    expect(requests).toEqual(["anchor", "anchor", "older"]);
  });

  it("HistorySync desembrulha wrappers e formata os novos tipos", () => {
    const parsed = parseHistorySyncEvent(sync([{ ID: LIA, messages: [
      hmsg("e1", LIA, { content: { ephemeralMessage: { message: { conversation: "efêmera" } } } }),
      hmsg("d1", LIA, { content: { deviceSentMessage: { message: { conversation: "aparelho" } } } }),
      hmsg("v1", LIA, { content: { viewOnceMessageV2: { message: { imageMessage: { caption: "única" } } } } }),
      hmsg("s1", LIA, { content: { stickerMessage: {} } }),
      hmsg("c1", LIA, { content: { contactMessage: { displayName: "Ana" } } }),
      hmsg("l1", LIA, { content: { locationMessage: { address: "Rua A" } } }),
      hmsg("p1", LIA, { content: { pollCreationMessage: { name: "Sim?", options: [{ optionName: "Sim" }, { optionName: "Não" }] } } }),
    ] }]));
    const byId = new Map(parsed.messages.map((m) => [m.waId, m]));
    expect(byId.get("e1")).toMatchObject({ kind: "text", text: "efêmera" });
    expect(byId.get("d1")).toMatchObject({ kind: "text", text: "aparelho" });
    expect(byId.get("v1")).toMatchObject({
      kind: "image",
      text: "[imagem — o Zapiro não consegue ler; legenda: única]",
    });
    expect(byId.get("s1")).toMatchObject({ kind: "sticker", text: "[figurinha — o Zapiro não consegue ler]" });
    expect(byId.get("c1")).toMatchObject({ kind: "contact", text: "[contato: Ana]" });
    expect(byId.get("l1")).toMatchObject({ kind: "location", text: "[localização: Rua A]" });
    expect(byId.get("p1")).toMatchObject({ kind: "poll", text: "[enquete] Sim? — opções: Sim, Não" });
  });
});
