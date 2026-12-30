import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { decryptText, encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseMessageEvent, type MessageKind } from "../src/events.js";
import { presentLegacy } from "../src/identity.js";
import { captionFromStoredText } from "../src/media.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

function validAudioWav(seconds = 0.5) {
  const sampleRate = 8000;
  const dataSize = Math.floor(seconds * sampleRate) * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataSize, 40);
  const marker = Buffer.from("VALID-AUDIO-UNIQUE");
  marker.copy(wav, 44);
  for (let i = 44 + marker.length; i < wav.length; i++) wav[i] = i % 251;
  return wav;
}

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
  server: Server;
  base: string;
}
let ctx: Ctx;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, wuz, createTranscriber(config), cache);
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, cache, server, base };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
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

function liveEvent(id: string, content: Record<string, unknown>, chat = LIA) {
  return {
    Info: {
      ID: id,
      Chat: chat,
      Sender: chat,
      IsGroup: chat.endsWith("@g.us"),
      IsFromMe: false,
      PushName: "Lia",
      Timestamp: new Date().toISOString(),
    },
    Message: content,
  };
}

function groupEvent(
  id: string,
  content: Record<string, unknown>,
  opts: { sender?: string; pushName?: string } = {},
) {
  return {
    Info: {
      ID: id,
      Chat: GROUP,
      Sender: opts.sender ?? LIA,
      IsGroup: true,
      IsFromMe: false,
      PushName: opts.pushName ?? "Lia",
      Timestamp: new Date().toISOString(),
    },
    Message: content,
  };
}

function sha256B64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

async function postWebhook(userId: string, body: unknown) {
  return fetch(ctx.base + "/webhooks/wuzapi?secret=" + encodeURIComponent("segredo-" + userId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 500);
  return entries.map((e) => e.waId).sort();
}

describe("transparência de mídia e tipos não suportados", () => {
  it("imagem, vídeo, documento, figurinha, ptv e álbum explicam que não são lidos", async () => {
    const user = await seedConnected("midia@example.com");
    const cases: Array<{ id: string; content: Record<string, unknown>; kind: string; text: string }> = [
      {
        id: "img",
        content: { imageMessage: { caption: "praia" } },
        kind: "image",
        text: "[imagem — o Zapiro não consegue ler; legenda: praia]",
      },
      {
        id: "vid",
        content: { videoMessage: {} },
        kind: "video",
        text: "[vídeo — o Zapiro não consegue ler]",
      },
      {
        id: "doc",
        content: { documentMessage: { fileName: "contrato.pdf", caption: "assinado" } },
        kind: "document",
        text: "[documento — o Zapiro não consegue ler; arquivo: contrato.pdf; legenda: assinado]",
      },
      {
        id: "stk",
        content: { stickerMessage: { mimetype: "image/webp" } },
        kind: "sticker",
        text: "[figurinha — o Zapiro não consegue ler]",
      },
      {
        id: "ptv",
        content: { ptvMessage: { caption: "rápido" } },
        kind: "video",
        text: "[vídeo circular — o Zapiro não consegue ler; legenda: rápido]",
      },
      {
        id: "alb",
        content: { albumMessage: { expectedImageCount: 2, expectedVideoCount: 1 } },
        kind: "other",
        text: "[álbum — o Zapiro não consegue ler (2 imagens, 1 vídeo)]",
      },
    ];
    for (const item of cases) {
      const parsed = parseMessageEvent(liveEvent(item.id, item.content));
      expect(parsed).toMatchObject({
        kind: item.kind,
        text: item.text,
        readable: false,
        unsupported: false,
      });
      await ctx.store.ingestWebhookEvent(user.id, liveEvent(item.id, item.content));
    }
    const messages = await ctx.store.listMessages(user.id, LIA, 20, false);
    const byId = new Map(messages.map((m) => [String(m.id), m]));
    for (const item of cases) {
      expect(byId.get(item.id)).toMatchObject({
        kind: item.kind,
        text: item.text,
        readable: false,
        unsupported: false,
      });
    }
  });

  it("tipo desconhecido vira unsupported com a chave proto, nunca [mensagem]", async () => {
    const user = await seedConnected("desconhecido@example.com");
    const parsed = parseMessageEvent(liveEvent("foo", { fooBarMessage: { any: 1 } }));
    expect(parsed).toMatchObject({
      kind: "unsupported",
      text: "[tipo de mensagem não suportado: fooBarMessage]",
      contentType: "fooBarMessage",
      readable: false,
      unsupported: true,
    });
    expect(parsed?.text).not.toBe("[mensagem]");
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("foo", { fooBarMessage: { any: 1 } }));
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages[0]).toMatchObject({
      kind: "unsupported",
      text: "[tipo de mensagem não suportado: fooBarMessage]",
      readable: false,
      unsupported: true,
    });
  });

  it("placeholder, conditionalReveal sem conteúdo e secretEncrypted têm frases próprias", () => {
    const placeholder = parseMessageEvent(liveEvent("ph", { placeholderMessage: {} }));
    expect(placeholder).toMatchObject({
      kind: "unsupported",
      text: "[tipo de mensagem não suportado: placeholderMessage]",
      readable: false,
      unsupported: true,
    });
    expect(placeholder?.text).not.toBe("[mensagem]");

    const reveal = parseMessageEvent(liveEvent("cr", { conditionalRevealMessage: { encPayload: "x" } }));
    expect(reveal).toMatchObject({
      kind: "unsupported",
      text: "[mensagem com conteúdo oculto — o Zapiro não consegue ler]",
      readable: false,
      unsupported: true,
    });
    const secret = parseMessageEvent(liveEvent("se", { secretEncryptedMessage: { encPayload: "x" } }));
    expect(secret).toMatchObject({
      kind: "unsupported",
      text: "[mensagem com conteúdo oculto — o Zapiro não consegue ler]",
      readable: false,
      unsupported: true,
    });

    const revealWithContent = parseMessageEvent(liveEvent("cr2", {
      conditionalRevealMessage: { message: { conversation: "texto revelado" } },
    }));
    expect(revealWithContent).toMatchObject({ kind: "text", text: "texto revelado", readable: true });
  });

  it("cache legado [mensagem] aparece transparente e continua fora da âncora quando há real", async () => {
    const user = await seedConnected("legado-mensagem@example.com");
    const now = Date.now();
    await ctx.store.ingestParsed(user.id, {
      waId: "legacy-old",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "other",
      text: "[mensagem]",
      sentAt: new Date(now - 5 * HOUR),
      media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "real",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "mensagem real",
      sentAt: new Date(now - 2 * HOUR),
      media: null,
    });
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    const legacy = messages.find((m) => m.id === "legacy-old");
    expect(legacy).toMatchObject({
      kind: "unsupported",
      text: "[tipo de mensagem não suportado]",
      readable: false,
      unsupported: true,
    });
    expect((await ctx.store.findSyncAnchor(user.id, LIA))?.waId).toBe("real");
  });

  it("cache legado de imagem mostra legenda transparente sem regravar o ciphertext", async () => {
    const user = await seedConnected("legado-img@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, name: "Lia" });
    const payload = {
      chatJid: LIA,
      waId: "old-img",
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      kind: "image",
      text: "foto na praia",
      media: null,
      sentAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
    };
    const encrypted = encryptText(ctx.store.config.messageEncryptionKey, JSON.stringify(payload));
    await ctx.cache.put(
      {
        userId: user.id,
        chatHash: ctx.store.jidHash(LIA),
        waId: "old-img",
        payload: encrypted,
        sentAtMs: Date.now(),
        expiresAtMs: Date.now() + 24 * HOUR,
      },
      50,
    );
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages[0]).toMatchObject({
      text: "[imagem — o Zapiro não consegue ler; legenda: foto na praia]",
      readable: false,
      unsupported: false,
    });
    const after = (await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "old-img"))!.payload;
    expect(after).toBe(encrypted);
    expect(JSON.parse(decryptText(ctx.store.config.messageEncryptionKey, after)).text).toBe("foto na praia");
  });

  it("cache legado de imagem baixável muda para use get_media sem regravar o ciphertext", async () => {
    const user = await seedConnected("legado-img-baixavel@example.com");
    await ctx.store.upsertChat(user.id, { jid: LIA, isGroup: false, name: "Lia" });
    const payload = {
      chatJid: LIA,
      waId: "old-img-download",
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      kind: "image",
      text: "[imagem — o Zapiro não lê o conteúdo; legenda: praia]",
      media: { url: "https://example.invalid/foto", mediaKey: "k" },
      sentAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
    };
    const encrypted = encryptText(ctx.store.config.messageEncryptionKey, JSON.stringify(payload));
    await ctx.cache.put(
      {
        userId: user.id,
        chatHash: ctx.store.jidHash(LIA),
        waId: "old-img-download",
        payload: encrypted,
        sentAtMs: Date.now(),
        expiresAtMs: Date.now() + 24 * HOUR,
      },
      50,
    );
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages[0]).toMatchObject({
      text: "[imagem — use get_media para ver; legenda: praia]",
      readable: false,
      unsupported: false,
    });
    const after = (await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "old-img-download"))!.payload;
    expect(after).toBe(encrypted);
    expect(captionFromStoredText("[imagem — o Zapiro não lê o conteúdo; legenda: praia]")).toBe("praia");
    expect(captionFromStoredText("[imagem — use get_media para ver; legenda: praia]")).toBe("praia");
    expect(
      captionFromStoredText("[documento — o Zapiro não consegue ler; arquivo: contrato.pdf; legenda: assinado]"),
    ).toBe("assinado");
  });

  it("mídia editada mantém o marcador (editada) depois da frase recalculada", () => {
    const media = { url: "https://mmg.whatsapp.net/x", mediaKey: "k" };
    expect(
      presentLegacy({ kind: "image", text: "[imagem — o Zapiro não lê o conteúdo; legenda: praia] (editada)", media }).text,
    ).toBe("[imagem — use get_media para ver; legenda: praia] (editada)");
    expect(
      presentLegacy({ kind: "image", text: "[imagem — use get_media para ver; legenda: praia] (editada)", media }).text,
    ).toBe("[imagem — use get_media para ver; legenda: praia] (editada)");
    expect(presentLegacy({ kind: "audio", text: "[áudio] bom dia (editada)", media }).text).toBe("[áudio] bom dia (editada)");
    expect(presentLegacy({ kind: "image", text: "[imagem — use get_media para ver]", media }).text).toBe(
      "[imagem — use get_media para ver]",
    );
  });
});

describe("votos de enquete pelo webhook real", () => {
  it("repassa pollVote irmão de event, inclusive embrulhado em jsonData", async () => {
    const user = await seedConnected("poll-webhook@example.com");
    const created = await postWebhook(user.id, {
      type: "Message",
      event: groupEvent("poll-real", {
        pollCreationMessageV3: { name: "Qual?", options: [{ optionName: "A" }, { optionName: "B" }] },
      }),
    });
    expect(created.status).toBe(200);

    const wrapped = await postWebhook(user.id, {
      jsonData: JSON.stringify({
        type: "Message",
        event: groupEvent(
          "vote-real-1",
          { pollUpdateMessage: { pollCreationMessageKey: { ID: "poll-real" } } },
          { sender: "5511922222222@s.whatsapp.net", pushName: "Bruno" },
        ),
        pollVote: {
          pollCreationMsgID: "poll-real",
          selectedOptions: [],
          selectedHashesB64: [sha256B64("A")],
        },
      }),
    });
    expect(wrapped.status).toBe(200);

    const direct = await postWebhook(user.id, {
      type: "Message",
      event: groupEvent(
        "vote-real-2",
        { pollUpdateMessage: { pollCreationMessageKey: { ID: "poll-real" } } },
        { sender: "5511933333333@s.whatsapp.net", pushName: "Carla" },
      ),
      pollVote: {
        pollCreationMsgID: "poll-real",
        selectedOptions: ["B"],
        selectedHashesB64: [],
      },
    });
    expect(direct.status).toBe(200);

    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: "poll-real", kind: "poll" });
    expect(String(messages[0]?.text)).toContain("Bruno: A");
    expect(String(messages[0]?.text)).toContain("Carla: B");
    expect(await ctx.store.findSyncAnchor(user.id, GROUP)).toMatchObject({ waId: "poll-real" });
  });
});

describe("UndecryptableMessage", () => {
  it("webhook grava placeholder, respeita retenção e não cria âncora", async () => {
    const user = await seedConnected("undecrypt@example.com");
    const res = await postWebhook(user.id, {
      type: "UndecryptableMessage",
      event: {
        Info: {
          ID: "u1",
          Chat: GROUP,
          Sender: "5511988887777@s.whatsapp.net",
          IsGroup: true,
          IsFromMe: false,
          Timestamp: new Date().toISOString(),
        },
        IsUnavailable: false,
        UnavailableType: "view_once",
      },
    });
    expect(res.status).toBe(200);
    expect(await cachedIds(user.id, GROUP)).toEqual(["u1"]);
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    expect(messages[0]).toMatchObject({
      id: "u1",
      kind: "unsupported",
      text: "[mensagem não descriptografada — o Zapiro não consegue ler]",
      readable: false,
      unsupported: true,
    });
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(GROUP))).toBeNull();
    expect(await ctx.store.findSyncAnchor(user.id, GROUP)).toBeNull();

    // Mensagem velha demais não entra no cache.
    await ctx.store.ingestUndecryptableEvent(user.id, {
      Info: {
        ID: "u-old",
        Chat: GROUP,
        Sender: "5511988887777@s.whatsapp.net",
        IsGroup: true,
        IsFromMe: false,
        Timestamp: new Date(Date.now() - 30 * HOUR).toISOString(),
      },
    });
    expect(await cachedIds(user.id, GROUP)).toEqual(["u1"]);
  });

  it("conversa bloqueada não cacheia undecryptable", async () => {
    const user = await seedConnected("bloqueada-und@example.com");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Bloqueado" });
    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    await ctx.store.ingestUndecryptableEvent(user.id, {
      Info: {
        ID: "ub",
        Chat: GROUP,
        Sender: "5511988887777@s.whatsapp.net",
        IsGroup: true,
        IsFromMe: false,
        Timestamp: new Date().toISOString(),
      },
    });
    expect(await cachedIds(user.id, GROUP)).toEqual([]);
  });

  it("mensagem real com mesmo ID substitui placeholder e undecryptable tardio não apaga real", async () => {
    const user = await seedConnected("substitui@example.com");
    const sentAt = new Date();
    const und = {
      Info: {
        ID: "same-id",
        Chat: LIA,
        Sender: LIA,
        IsGroup: false,
        IsFromMe: false,
        Timestamp: sentAt.toISOString(),
      },
      UnavailableType: "sender_drop",
    };
    await ctx.store.ingestUndecryptableEvent(user.id, und);
    expect((await ctx.store.listMessages(user.id, LIA, 5, false))[0]?.text)
      .toContain("não descriptografada");
    const beforeEntry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "same-id");

    await ctx.store.ingestWebhookEvent(user.id, liveEvent("same-id", { conversation: "agora legível" }));
    const replaced = await ctx.store.listMessages(user.id, LIA, 5, false);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toMatchObject({ text: "agora legível", readable: true, unsupported: false });
    const afterEntry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "same-id");
    expect(afterEntry?.sentAtMs).toBe(beforeEntry?.sentAtMs);
    expect(afterEntry?.expiresAtMs).toBe(beforeEntry?.expiresAtMs);

    await ctx.store.ingestUndecryptableEvent(user.id, {
      ...und,
      Info: { ...und.Info, ID: "real-first" },
    });
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("real-first", { conversation: "conteúdo real" }));
    await ctx.store.ingestUndecryptableEvent(user.id, {
      ...und,
      Info: { ...und.Info, ID: "real-first" },
    });
    const list = await ctx.store.listMessages(user.id, LIA, 5, false);
    expect(list.find((m) => m.id === "real-first")?.text).toBe("conteúdo real");
  });
});

describe("revogação de undecryptable e placeholders", () => {
  it("revogação limpa undecryptable e decrypt posterior não sobrescreve [mensagem apagada]", async () => {
    const user = await seedConnected("revoke-undecrypt@example.com");
    const sentAt = new Date();
    await ctx.store.ingestUndecryptableEvent(user.id, {
      Info: {
        ID: "rev-u1",
        Chat: LIA,
        Sender: LIA,
        IsGroup: false,
        IsFromMe: false,
        Timestamp: sentAt.toISOString(),
      },
      UnavailableType: "sender_drop",
    });
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("revoke-u1", {
      protocolMessage: { type: 0, key: { ID: "rev-u1" } },
    }));
    const entry = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "rev-u1");
    const payload = JSON.parse(decryptText(ctx.store.config.messageEncryptionKey, entry!.payload)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      kind: "other",
      text: "[mensagem apagada]",
      readable: true,
      unsupported: false,
    });
    expect(payload.undecryptable).toBeUndefined();
    expect(await ctx.store.findSyncAnchor(user.id, LIA)).toBeNull();

    // O decrypt tardio com o mesmo id não desfaz a revogação.
    await ctx.store.ingestWebhookEvent(user.id, liveEvent("rev-u1", { conversation: "decrypt tardio" }));
    const messages = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: "rev-u1",
      kind: "other",
      text: "[mensagem apagada]",
      readable: true,
      unsupported: false,
    });
    expect(await ctx.store.findSyncAnchor(user.id, LIA)).toBeNull();

    // Cache antigo com a flag undecryptable ainda mostra a mensagem apagada.
    const legacyPayload = {
      chatJid: LIA,
      waId: "old-revoked",
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      kind: "unsupported",
      text: "[mensagem apagada]",
      media: null,
      sentAt: sentAt.toISOString(),
      expiresAt: new Date(Date.now() + 24 * HOUR).toISOString(),
      undecryptable: true,
      readable: false,
      unsupported: true,
    };
    await ctx.cache.put(
      {
        userId: user.id,
        chatHash: ctx.store.jidHash(LIA),
        waId: "old-revoked",
        payload: encryptText(ctx.store.config.messageEncryptionKey, JSON.stringify(legacyPayload)),
        sentAtMs: Date.now(),
        expiresAtMs: Date.now() + 24 * HOUR,
      },
      50,
    );
    const withLegacy = await ctx.store.listMessages(user.id, LIA, 10, false);
    expect(withLegacy.find((m) => m.id === "old-revoked")).toMatchObject({
      kind: "other",
      text: "[mensagem apagada]",
      readable: true,
      unsupported: false,
    });
    expect(await ctx.store.findSyncAnchor(user.id, LIA)).toBeNull();
  });

  it("primeira cópia só com senderKeyDistributionMessage é ignorada; versão real sobrescreve placeholder/unsupported/[mensagem]", async () => {
    const user = await seedConnected("skdm-group@example.com");
    await postWebhook(user.id, {
      type: "Message",
      event: groupEvent("skdm-1", {
        senderKeyDistributionMessage: { groupID: "g" },
        messageContextInfo: {},
      }),
    });
    expect(await ctx.cache.listChat(user.id, ctx.store.jidHash(GROUP), 50)).toEqual([]);
    expect(await ctx.cache.getAnchor(user.id, ctx.store.jidHash(GROUP))).toBeNull();
    expect(await ctx.store.findSyncAnchor(user.id, GROUP)).toBeNull();
    expect(await ctx.store.getChat(user.id, GROUP)).toBeNull();

    const placeholders: Array<[string, MessageKind, string]> = [
      ["ph-unsupported", "unsupported", "[tipo de mensagem não suportado: fooMessage]"],
      ["ph-legacy", "other", "[mensagem]"],
    ];
    for (const [id, kind, text] of placeholders) {
      await ctx.store.ingestParsed(user.id, {
        waId: id,
        chatJid: GROUP,
        senderJid: LIA,
        senderName: "Lia",
        fromMe: false,
        isGroup: true,
        kind,
        text,
        sentAt: new Date(Date.now() - HOUR),
        media: null,
      });
    }
    await ctx.store.ingestWebhookEvent(user.id, groupEvent("ph-unsupported", { conversation: "conteúdo real 1" }));
    await ctx.store.ingestWebhookEvent(user.id, groupEvent("ph-legacy", { conversation: "conteúdo real 2" }));
    const messages = await ctx.store.listMessages(user.id, GROUP, 10, false);
    const byId = new Map(messages.map((m) => [String(m.id), m]));
    expect(byId.get("ph-unsupported")).toMatchObject({
      kind: "text",
      text: "conteúdo real 1",
      readable: true,
      unsupported: false,
    });
    expect(byId.get("ph-legacy")).toMatchObject({
      kind: "text",
      text: "conteúdo real 2",
      readable: true,
      unsupported: false,
    });
  });
});

describe("áudio: transcrição e transparência", () => {
  it("falha de transcrição e download indisponível explicam o problema; sucesso fica [áudio]", async () => {
    const validAudio = validAudioWav();
    ctx.wuz.audioBytes = validAudio;
    const user = await seedConnected("audio@example.com");
    await ctx.store.setChatPermission(user.id, LIA, "read");
    await ctx.store.ingestParsed(user.id, {
      waId: "a1",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "audio",
      text: "[áudio]",
      sentAt: new Date(),
      media: { url: "https://example.invalid/a", mediaKey: "k", mimetype: "audio/ogg" },
    });

    const notRequested = await ctx.store.listMessages(user.id, LIA, 5, false);
    expect(notRequested[0]).toMatchObject({
      kind: "audio",
      text: "[áudio — use get_media para transcrever]",
      readable: false,
      unsupported: false,
    });

    let failedCalls = 0;
    const failedCapture: { received: Buffer | null; copy: Buffer | null } = { received: null, copy: null };
    const failingStore = new Store(
      ctx.db,
      ctx.store.config,
      ctx.wuz,
      async (audio) => {
        failedCalls += 1;
        failedCapture.received = audio;
        failedCapture.copy = Buffer.from(audio);
        return "";
      },
      ctx.cache,
    );
    const failed = await failingStore.listMessages(user.id, LIA, 5, true);
    expect(failedCalls).toBe(1);
    expect(failedCapture.copy?.equals(validAudio)).toBe(true);
    expect(failedCapture.received!.every((byte) => byte === 0)).toBe(true);
    expect(ctx.wuz.lastAudio?.every((byte) => byte === 0)).toBe(true);
    expect(failed[0]).toMatchObject({
      kind: "audio",
      text: "[áudio — o Zapiro não conseguiu transcrever]",
      readable: false,
      unsupported: false,
    });

    // Sem provedor de transcrição configurado, a mensagem é a mesma.
    const disabled = await ctx.store.listMessages(user.id, LIA, 5, true);
    expect(disabled[0]).toMatchObject({
      kind: "audio",
      text: "[áudio — o Zapiro não conseguiu transcrever]",
      readable: false,
      unsupported: false,
    });

    const originalDownload = ctx.wuz.downloadAudio.bind(ctx.wuz);
    ctx.wuz.downloadAudio = async () => {
      throw new Error("download falhou");
    };
    const unavailable = await ctx.store.listMessages(user.id, LIA, 5, true);
    expect(unavailable[0]).toMatchObject({
      kind: "audio",
      text: "[áudio — transcrição indisponível]",
      readable: false,
      unsupported: false,
    });
    ctx.wuz.downloadAudio = originalDownload;

    let successCalls = 0;
    const successCapture: { received: Buffer | null; copy: Buffer | null } = { received: null, copy: null };
    const successStore = new Store(
      ctx.db,
      ctx.store.config,
      ctx.wuz,
      async (audio) => {
        successCalls += 1;
        successCapture.received = audio;
        successCapture.copy = Buffer.from(audio);
        return "bom dia pessoal";
      },
      ctx.cache,
    );
    const success = await successStore.listMessages(user.id, LIA, 5, true);
    expect(successCalls).toBe(1);
    expect(successCapture.copy?.equals(validAudio)).toBe(true);
    expect(successCapture.received!.every((byte) => byte === 0)).toBe(true);
    expect(ctx.wuz.lastAudio?.every((byte) => byte === 0)).toBe(true);
    expect(success[0]).toMatchObject({
      kind: "audio",
      text: "[áudio] bom dia pessoal",
      readable: true,
      unsupported: false,
    });

    const cached = await ctx.cache.get(user.id, ctx.store.jidHash(LIA), "a1");
    expect(cached).toBeTruthy();
    expect(cached!.payload.startsWith("v1.")).toBe(true);
    const decoded = decryptText(ctx.store.config.messageEncryptionKey, cached!.payload);
    expect(decoded).not.toContain("VALID-AUDIO-UNIQUE");
    for (const audio of [validAudio, successCapture.copy!]) {
      const encoded = audio.toString("base64");
      expect(decoded).not.toContain(encoded.slice(0, 80));
      expect(decoded).not.toContain(encoded.slice(-80));
    }
  });

  it("busca usa a frase de get_media para áudio baixável e mantém transcrição já existente", async () => {
    const user = await seedConnected("audio-search@example.com");
    await ctx.store.setChatPermission(user.id, LIA, "read");
    await ctx.store.ingestParsed(user.id, {
      waId: "a-search",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "audio",
      text: "[áudio]",
      sentAt: new Date(),
      media: { url: "https://example.invalid/a", mediaKey: "k", mimetype: "audio/ogg" },
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "a-transcribed",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "audio",
      text: "[áudio] bom dia pessoal",
      sentAt: new Date(),
      media: null,
    });
    const hits = await ctx.store.searchMessages(user.id, "áudio", 10);
    const byId = new Map(hits.map((m) => [String(m.id), m]));
    expect(byId.get("a-search")).toMatchObject({
      kind: "audio",
      text: "[áudio — use get_media para transcrever]",
      readable: false,
      unsupported: false,
    });
    expect(String(byId.get("a-search")?.text)).not.toContain("não transcreveu");
    expect(String(byId.get("a-search")?.text)).not.toContain("a busca não transcreve");
    expect(byId.get("a-transcribed")).toMatchObject({
      kind: "audio",
      text: "[áudio] bom dia pessoal",
      readable: true,
      unsupported: false,
    });
  });
});
