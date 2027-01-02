import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { decryptText, encryptText } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { parseHistorySyncEvent, parseMessageEvent } from "../src/events.js";
import { MEDIA_LIMITS, pdfFailureMessage, tryAcquireMediaSlot, resetMediaSlotsForTests } from "../src/media.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber, transcribeLocal, type Transcriber } from "../src/transcribe.js";
import { createWuzapiClient, WuzapiError, type MediaDescriptor, type MediaKind } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

const ffmpegOk = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const pdftotextOk = spawnSync("pdftotext", ["-v"], { stdio: "ignore" }).status === 0;
const fixtureDir = join(tmpdir(), `zapiro-media-fixtures-${process.pid}`);
let videoFixture: Buffer = Buffer.alloc(0);
let videoNoAudioFixture: Buffer = Buffer.alloc(0);
let webpFixture: Buffer = Buffer.alloc(0);

beforeAll(() => {
  if (!ffmpegOk) return;
  mkdirSync(fixtureDir, { recursive: true });
  const videoPath = join(fixtureDir, "tiny.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=16x16:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=f=1000:d=1",
      "-shortest",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      videoPath,
    ],
    { stdio: "ignore" },
  );
  videoFixture = readFileSync(videoPath);
  const noAudioPath = join(fixtureDir, "tiny-no-audio.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=16x16:d=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      noAudioPath,
    ],
    { stdio: "ignore" },
  );
  videoNoAudioFixture = readFileSync(noAudioPath);
  const webpPath = join(fixtureDir, "tiny.webp");
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=blue:s=16x16:d=1", "-frames:v", "1", webpPath],
    { stdio: "ignore" },
  );
  webpFixture = readFileSync(webpPath);
});

afterAll(() => {
  if (ffmpegOk) rmSync(fixtureDir, { recursive: true, force: true });
});

let db: Db;
let wuz: FakeWuzapi;
let cache: MemoryMessageCache;
let base: string;
let port: number;
let mediaTmp: string;
let activeServer: Server | null = null;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const free = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return free;
}

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  wuz = new FakeWuzapi();
  cache = new MemoryMessageCache();
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  mediaTmp = mkdtempSync(join(tmpdir(), "zapiro-media-tmp-"));
  process.env.ZAPIRO_MEDIA_TMP = mediaTmp;
  activeServer = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetMediaSlotsForTests();
  delete process.env.ZAPIRO_MEDIA_TMP;
  if (activeServer) {
    const server = activeServer;
    activeServer = null;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
  await db.close();
  rmSync(mediaTmp, { recursive: true, force: true });
});

function makeStore(env: Record<string, string> = {}, transcriber?: Transcriber): Store {
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
    ...env,
  });
  return new Store(db, config, wuz, createTranscriber(config, transcriber), cache);
}

async function seedConnected(store: Store, email = "midia@example.com", phone = "5511999999999") {
  const user = await store.ensureUser(email);
  await startPhonePairing(store, store.config, user.id, phone);
  wuz.loggedIn = true;
  wuz.connected = true;
  await db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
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

function groupEvent(id: string, content: Record<string, unknown>) {
  return {
    Info: {
      ID: id,
      Chat: GROUP,
      Sender: LIA,
      IsGroup: true,
      IsFromMe: false,
      PushName: "Lia",
      Timestamp: new Date().toISOString(),
    },
    Message: content,
  };
}

function hmsg(id: string, content: Record<string, unknown>, chat = LIA) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id },
      messageTimestamp: Math.floor(Date.now() / 1000) - 60,
      pushName: "Lia",
      message: content,
    },
  };
}

function historySync(conversations: unknown[]) {
  return { Data: { syncType: 3, conversations } };
}

function mediaDesc(overrides: Partial<MediaDescriptor & Record<string, unknown>> = {}) {
  return {
    url: "https://cdn.example/segredo-abc",
    directPath: "/direct/segredo-abc",
    mimetype: "image/jpeg",
    fileSha256: "sha256-base64",
    fileEncSha256: "enc-sha256-base64",
    fileLength: 1234,
    mediaKey: "chave-secreta-midia",
    ...overrides,
  };
}

function imageContent(caption = "praia", media = mediaDesc({ width: 800, height: 600 })) {
  return { imageMessage: { caption, jpegThumbnail: "AAAA", ...media } };
}

function escapePdfText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function makePdf(contentStream: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(contentStream, "latin1")} >>\nstream\n${contentStream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

async function decodedCache(store: Store, userId: string, id: string, jid = LIA) {
  const entry = await cache.get(userId, store.jidHash(jid), id);
  if (!entry) throw new Error("entrada não encontrada");
  return JSON.parse(decryptText(store.config.messageEncryptionKey, entry.payload)) as Record<string, unknown>;
}

async function startApp(store: Store): Promise<void> {
  const app = createApp({ config: store.config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  activeServer = server;
}

async function oauthToken(email: string, scope = "mcp whatsapp.read whatsapp.send"): Promise<string> {
  const cookie = await testAuthCookie(email);
  const registered = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "teste",
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: {
      cookie,
      origin: new URL(base).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      decision: "allow",
      query: new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: "http://localhost:9999/callback",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "xyz",
        scope,
        resource: `${base}/mcp`,
      }).toString(),
    }),
    redirect: "manual",
  });
  const location = authorize.headers.get("location");
  if (!location) throw new Error("authorize falhou");
  const code = new URL(location).searchParams.get("code");
  const tokenResponse = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${base}/mcp`,
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string };
  if (!tokens.access_token) throw new Error("token falhou");
  return tokens.access_token;
}

interface ToolResultBody {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
}

async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<ToolResultBody> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as { result: ToolResultBody };
  return parsed.result;
}

async function waitForLogs(n: number) {
  for (let i = 0; i < 100; i += 1) {
    const rows = (await db.query<Record<string, unknown>>("SELECT * FROM mcp_call_log ORDER BY id")).rows;
    if (rows.length >= n) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return (await db.query<Record<string, unknown>>("SELECT * FROM mcp_call_log ORDER BY id")).rows;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return (await db.query<Record<string, unknown>>("SELECT * FROM mcp_call_log ORDER BY id")).rows;
}

async function ingestLiveImage(store: Store, userId: string, id = "img-1", caption = "praia") {
  await store.ingestWebhookEvent(userId, liveEvent(id, imageContent(caption)));
}

describe("metadados de mídia no parser e no cache", () => {
  it("guarda descritor de imagem, vídeo, ptv, documento, figurinha e áudio sem miniaturas", () => {
    const baseMedia = mediaDesc();
    const cases: Array<{
      key: string;
      content: Record<string, unknown>;
      media: Record<string, unknown>;
      text: string;
      kind: string;
    }> = [
      {
        key: "image",
        content: { imageMessage: { caption: "praia", jpegThumbnail: "AAAA", ...baseMedia, width: 800, height: 600 } },
        media: { ...baseMedia, width: 800, height: 600 },
        text: "[imagem — use get_media para ver; legenda: praia]",
        kind: "image",
      },
      {
        key: "video",
        content: { videoMessage: { caption: "clipe", jpegThumbnail: "AAAA", ...baseMedia, mimetype: "video/mp4", seconds: 40, width: 640, height: 360 } },
        media: { ...baseMedia, mimetype: "video/mp4", seconds: 40, width: 640, height: 360 },
        text: "[vídeo — use get_media para ver os quadros e a transcrição; legenda: clipe]",
        kind: "video",
      },
      {
        key: "ptv",
        content: { ptvMessage: { caption: "rápido", ...baseMedia, mimetype: "video/mp4", seconds: 5 } },
        media: { ...baseMedia, mimetype: "video/mp4", seconds: 5 },
        text: "[vídeo circular — use get_media para ver os quadros e a transcrição; legenda: rápido]",
        kind: "video",
      },
      {
        key: "document",
        content: { documentMessage: { fileName: "contrato.pdf", caption: "assinado", ...baseMedia, mimetype: "application/pdf", pageCount: 2 } },
        media: { ...baseMedia, mimetype: "application/pdf", fileName: "contrato.pdf", pageCount: 2 },
        text: "[documento PDF: contrato.pdf — use get_media para ler; legenda: assinado]",
        kind: "document",
      },
      {
        key: "sticker",
        content: { stickerMessage: { ...baseMedia, mimetype: "image/webp", width: 512, height: 512 } },
        media: { ...baseMedia, mimetype: "image/webp", width: 512, height: 512 },
        text: "[figurinha — use get_media para ver]",
        kind: "sticker",
      },
      {
        key: "audio",
        content: { audioMessage: { ptt: true, ...baseMedia, mimetype: "audio/ogg", seconds: 12 } },
        media: { ...baseMedia, mimetype: "audio/ogg", seconds: 12 },
        text: "[áudio 0:12 — use get_media para transcrever]",
        kind: "audio",
      },
    ];
    for (const item of cases) {
      const parsed = parseMessageEvent(liveEvent("m-" + item.key, item.content));
      expect(parsed).toMatchObject({ kind: item.kind, text: item.text });
      expect(parsed?.media).toEqual(item.media);
      expect(JSON.stringify(parsed)).not.toContain("AAAA");
    }
  });

  it("HistorySync guarda os mesmos descritores, inclusive dentro de wrappers", () => {
    const baseMedia = mediaDesc();
    const event = historySync([
      {
        ID: LIA,
        name: "Lia",
        messages: [
          hmsg("h-img", {
            viewOnceMessageV2: {
              message: {
                imageMessage: { caption: "única", jpegThumbnail: "AAAA", ...baseMedia, width: 320, height: 240 },
              },
            },
          }),
          hmsg("h-vid", { videoMessage: { ...baseMedia, mimetype: "video/mp4", seconds: 8 } }),
          hmsg("h-ptv", { ptvMessage: { ...baseMedia, mimetype: "video/mp4", seconds: 4 } }),
          hmsg("h-doc", {
            documentWithCaptionMessage: {
              message: {
                documentMessage: { fileName: "nota.txt", ...baseMedia, mimetype: "text/plain", pageCount: 1 },
              },
            },
          }),
          hmsg("h-stk", { stickerMessage: { ...baseMedia, mimetype: "image/webp", width: 128, height: 128 } }),
          hmsg("h-aud", { ephemeralMessage: { message: { audioMessage: { ...baseMedia, mimetype: "audio/ogg", seconds: 3 } } } }),
        ],
      },
    ]);
    const parsed = parseHistorySyncEvent(event);
    const byId = new Map(parsed.messages.map((m) => [m.waId, m]));
    expect(byId.get("h-img")?.media).toMatchObject({ ...baseMedia, width: 320, height: 240 });
    expect(byId.get("h-vid")?.media).toMatchObject({ ...baseMedia, mimetype: "video/mp4", seconds: 8 });
    expect(byId.get("h-ptv")?.media).toMatchObject({ ...baseMedia, mimetype: "video/mp4", seconds: 4 });
    expect(byId.get("h-doc")?.media).toMatchObject({ ...baseMedia, mimetype: "text/plain", fileName: "nota.txt", pageCount: 1 });
    expect(byId.get("h-stk")?.media).toMatchObject({ ...baseMedia, mimetype: "image/webp", width: 128, height: 128 });
    expect(byId.get("h-aud")?.media).toMatchObject({ ...baseMedia, mimetype: "audio/ogg", seconds: 3 });
    expect(JSON.stringify(parsed)).not.toContain("AAAA");
  });

  it("payload criptografado contém o descritor e não contém miniatura", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await ingestLiveImage(store, user.id, "img-cache");
    const payload = await decodedCache(store, user.id, "img-cache");
    expect(payload.media).toMatchObject({ mediaKey: "chave-secreta-midia", url: "https://cdn.example/segredo-abc" });
    expect(JSON.stringify(payload)).not.toContain("AAAA");
    expect(JSON.stringify(payload)).not.toContain("jpegThumbnail");
  });
});

describe("cliente WuzAPI: download genérico", () => {
  it("usa rota por tipo, header token, corpo com MediaKey e aceita data-URL ou string JSON", async () => {
    const calls: Array<{ url: string; token: string | null; body: Record<string, unknown> }> = [];
    let responseData: unknown = { Mimetype: "image/jpeg", Data: "data:image/jpeg;base64,QUJD" };
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Headers;
      calls.push({
        url: String(input),
        token: headers.get("token"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ code: 200, success: true, data: responseData }), { status: 200 });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    const expected: Array<[MediaKind, string]> = [
      ["image", "/chat/downloadimage"],
      ["video", "/chat/downloadvideo"],
      ["audio", "/chat/downloadaudio"],
      ["document", "/chat/downloaddocument"],
      ["sticker", "/chat/downloadsticker"],
    ];
    for (const [kind, path] of expected) {
      const bytes = await client.downloadMedia("tok", kind, {
        url: "https://cdn/x",
        directPath: "/d/x",
        mimetype: "image/jpeg",
        fileSha256: "sha",
        fileEncSha256: "enc",
        fileLength: 3,
        mediaKey: "chave",
      });
      expect(bytes.toString()).toBe("ABC");
      const call = calls.at(-1)!;
      expect(call.url).toBe(`http://wuzapi:8080${path}`);
      expect(call.token).toBe("tok");
      expect(call.body.MediaKey).toBe("chave");
      expect(call.body.Url).toBe("https://cdn/x");
    }

    responseData = '{"Data":"data:audio/ogg;base64,QUJD"}';
    const fromString = await client.downloadMedia("tok", "audio", { url: "https://cdn/x", mediaKey: "k" });
    expect(fromString.toString()).toBe("ABC");

    responseData = { Data: "" };
    await expect(client.downloadMedia("tok", "image", { mediaKey: "k" })).rejects.toThrow("WuzAPI devolveu mídia vazia");

    const failing = (async () =>
      new Response(JSON.stringify({ success: false, error: "failed to download image" }), { status: 500 })) as typeof fetch;
    const failingClient = createWuzapiClient("http://wuzapi:8080", "admin", failing);
    await expect(failingClient.downloadMedia("tok", "image", { mediaKey: "k" })).rejects.toMatchObject({
      name: "WuzapiError",
      status: 500,
      path: "/chat/downloadimage",
    });
  });
});

describe("regras de cache e dica de mídia", () => {
  it("cópia vazia de grupo não grava; placeholder é substituído; cópia unsupported não apaga a real", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    expect(parseMessageEvent(groupEvent("skdm", { senderKeyDistributionMessage: { groupKey: "x" } }))).toBeNull();
    await store.ingestWebhookEvent(user.id, groupEvent("skdm", { senderKeyDistributionMessage: { groupKey: "x" } }));
    expect(await store.getChat(user.id, GROUP)).toBeNull();

    await store.ingestParsed(user.id, {
      waId: "img-ph",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "unsupported",
      text: "[tipo de mensagem não suportado]",
      sentAt: new Date(),
      media: null,
      readable: false,
      unsupported: true,
    });
    await ingestLiveImage(store, user.id, "img-ph");
    expect((await decodedCache(store, user.id, "img-ph")).media).toMatchObject({ mediaKey: "chave-secreta-midia" });

    await store.ingestParsed(user.id, {
      waId: "img-ph",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "unsupported",
      text: "[tipo de mensagem não suportado]",
      sentAt: new Date(),
      media: null,
      readable: false,
      unsupported: true,
    });
    const payload = await decodedCache(store, user.id, "img-ph");
    expect(payload.kind).toBe("image");
    expect(payload.media).toMatchObject({ mediaKey: "chave-secreta-midia" });
  });

  it("revogação zera mídia e get_media não baixa", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await ingestLiveImage(store, user.id, "img-rev");
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("rev-1", { protocolMessage: { type: 0, key: { ID: "img-rev", RemoteJID: LIA } } }),
    );
    const payload = await decodedCache(store, user.id, "img-rev");
    expect(payload).toMatchObject({ text: "[mensagem apagada]", media: null });
    await expect(store.analyzeChatMedia(user.id, LIA, "img-rev", {})).rejects.toThrow(/apagada/);
    expect(wuz.downloads).toBe(0);
  });

  it("get_messages e search_messages trazem media_available/media_hint e frases de get_media", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await ingestLiveImage(store, user.id, "img-dica", "praia-dica");
    await store.ingestParsed(user.id, {
      waId: "img-antiga",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "image",
      text: "[imagem]",
      sentAt: new Date(),
      media: null,
    });
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("aud-dica", { audioMessage: { ...mediaDesc(), mimetype: "audio/ogg", seconds: 2 } }),
    );
    await store.ingestParsed(user.id, {
      waId: "txt-dica",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "texto comum",
      sentAt: new Date(),
      media: null,
    });

    const messages = await store.listMessages(user.id, LIA, 20, false);
    const byId = new Map(messages.map((m) => [String(m.id), m]));
    expect(byId.get("img-dica")).toMatchObject({
      kind: "image",
      text: "[imagem — use get_media para ver; legenda: praia-dica]",
      media_available: true,
    });
    expect(String(byId.get("img-dica")?.media_hint)).toContain("get_media");
    expect(byId.get("img-antiga")).toMatchObject({
      kind: "image",
      text: "[imagem — o Zapiro não consegue ler]",
      media_available: false,
    });
    expect(byId.get("txt-dica")).not.toHaveProperty("media_available");
    expect(byId.get("txt-dica")).not.toHaveProperty("media_hint");

    const imageHits = await store.searchMessages(user.id, "praia-dica", 10);
    expect(imageHits[0]).toMatchObject({ id: "img-dica", media_available: true });
    expect(String(imageHits[0]?.media_hint)).toContain("get_media");
    const audioHits = await store.searchMessages(user.id, "áudio", 10);
    expect(audioHits.find((h) => h.id === "aud-dica")).toMatchObject({
      media_available: true,
    });
    expect(String(audioHits.find((h) => h.id === "aud-dica")?.text)).not.toContain("a busca não transcreve");
    expect(String(audioHits.find((h) => h.id === "aud-dica")?.text)).toContain("use get_media");
  });
});

describe("get_media: imagem, figurinha, áudio, vídeo e documento", () => {
  it("imagem feliz retorna bloco image no MCP, texto com legenda e nada em cache", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    wuz.mediaByKind.set("image", TINY_JPEG);
    await ingestLiveImage(store, user.id, "img-happy", "praia-boa");
    await startApp(store);
    const token = await oauthToken(user.email);

    const result = await callTool(token, "get_media", { chat_id: LIA, message_id: "img-happy" });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.type).toBe("text");
    const textPayload = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
    expect(textPayload).toMatchObject({ kind: "image", caption: "praia-boa", mime_type: "image/jpeg" });
    expect(result.content[0]?.text).not.toContain(TINY_JPEG.toString("base64"));
    expect(result.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      data: TINY_JPEG.toString("base64"),
    });
    expect(wuz.downloads).toBe(1);

    const entry = await cache.get(user.id, store.jidHash(LIA), "img-happy");
    expect(entry?.payload).not.toContain(TINY_JPEG.toString("base64"));
  });

  it.skipIf(!ffmpegOk)("figurinha webp é convertida para PNG com ffmpeg real", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    wuz.mediaByKind.set("sticker", webpFixture);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("stk-1", {
        stickerMessage: {
          ...mediaDesc(),
          mimetype: "image/webp",
          fileLength: webpFixture.length,
          width: 16,
          height: 16,
        },
      }),
    );
    const analysis = await store.analyzeChatMedia(user.id, LIA, "stk-1", {});
    expect(analysis.images).toHaveLength(1);
    expect(analysis.images[0]?.mimeType).toBe("image/png");
    expect(Array.from(analysis.images[0]!.data.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(analysis.text).toContain('"kind": "sticker"');
  });

  it("áudio transcrito devolve transcrição e duração; sem serviço configurado não baixa", async () => {
    const store = makeStore(
      { TRANSCRIBE_URL: "http://speaches.test", TRANSCRIBE_PROVIDER: "none" },
      async () => "bom dia",
    );
    const user = await seedConnected(store);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("aud-1", { audioMessage: { ...mediaDesc(), mimetype: "audio/ogg", seconds: 3 } }),
    );
    const analysis = await store.analyzeChatMedia(user.id, LIA, "aud-1", {});
    expect(analysis.text).toMatch(/^Transcrição \(pt\): bom dia/);
    expect(analysis.text).toContain("Duração: 3 s");
    expect(wuz.downloads).toBe(1);
    expect(wuz.lastAudio?.every((byte) => byte === 0)).toBe(true);

    const noService = makeStore();
    const user2 = await seedConnected(noService, "semtranscricao@example.com", "5511888888888");
    await noService.ingestWebhookEvent(
      user2.id,
      liveEvent("aud-2", { audioMessage: { ...mediaDesc(), mimetype: "audio/ogg", seconds: 3 } }),
    );
    wuz.downloads = 0;
    await expect(noService.analyzeChatMedia(user2.id, LIA, "aud-2", {})).rejects.toThrow(
      "Transcrição indisponível neste servidor.",
    );
    expect(wuz.downloads).toBe(0);
  });

  it("transcribeLocal envia multipart e omite language quando auto", async () => {
    const calls: Array<{ url: string; body: FormData }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), body: init?.body as FormData });
      return new Response(JSON.stringify({ text: "bom dia" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const config = loadConfig({
      NODE_ENV: "test",
      MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
      TRANSCRIBE_PROVIDER: "none",
      TRANSCRIBE_URL: "http://speaches.test/",
      TRANSCRIBE_MODEL: "modelo-x",
      TRANSCRIBE_LANGUAGE: "pt",
    });
    expect(config.transcribeUrl).toBe("http://speaches.test");
    const text = await transcribeLocal(config, Buffer.from("audio"), "audio/ogg", { language: "auto" });
    expect(text).toBe("bom dia");
    expect(calls[0]?.url).toBe("http://speaches.test/v1/audio/transcriptions");
    const autoForm = calls[0]!.body;
    expect(autoForm.get("model")).toBe("modelo-x");
    expect(autoForm.get("response_format")).toBe("json");
    expect(autoForm.get("language")).toBeNull();
    expect(autoForm.get("file")).toBeTruthy();

    await transcribeLocal(config, Buffer.from("audio"), "audio/ogg", { language: "pt" });
    expect(calls[1]!.body.get("language")).toBe("pt");
  });

  it.skipIf(!ffmpegOk)("vídeo com ffmpeg real extrai quadros, transcreve áudio e apaga temporário", async () => {
    const store = makeStore(
      { TRANSCRIBE_URL: "http://speaches.test", TRANSCRIBE_PROVIDER: "none" },
      async () => "oi do vídeo",
    );
    const user = await seedConnected(store);
    wuz.mediaByKind.set("video", videoFixture);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("vid-1", {
        videoMessage: {
          ...mediaDesc(),
          mimetype: "video/mp4",
          seconds: 1,
          fileLength: videoFixture.length,
          width: 16,
          height: 16,
        },
      }),
    );
    const analysis = await store.analyzeChatMedia(user.id, LIA, "vid-1", {});
    expect(analysis.images.length).toBeGreaterThanOrEqual(1);
    expect(analysis.images.length).toBeLessThanOrEqual(4);
    expect(analysis.images.every((image) => image.mimeType === "image/jpeg")).toBe(true);
    expect(analysis.text).toContain("Quadros do vídeo em anexo");
    expect(analysis.text).toContain("Transcrição (pt): oi do vídeo");
    expect(analysis.text).toContain("Duração: 1 s");
    expect(readdirSync(mediaTmp)).toEqual([]);
  });

  it.skipIf(!ffmpegOk)("vídeo sem faixa de áudio informa isso e mantém os quadros", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    wuz.mediaByKind.set("video", videoNoAudioFixture);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("vid-mudo", {
        ptvMessage: {
          ...mediaDesc(),
          mimetype: "video/mp4",
          seconds: 1,
          fileLength: videoNoAudioFixture.length,
        },
      }),
    );
    const analysis = await store.analyzeChatMedia(user.id, LIA, "vid-mudo", {});
    expect(analysis.images.length).toBeGreaterThanOrEqual(1);
    expect(analysis.text).toContain("Quadros do vídeo circular em anexo");
    expect(analysis.text).toContain("Este vídeo não tem faixa de áudio.");
    expect(readdirSync(mediaTmp)).toEqual([]);
  });

  it("documento texto pequeno devolve conteúdo e arquivo grande não é incluído", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    const textBytes = Buffer.from("conteúdo do contrato", "utf8");
    wuz.mediaByKind.set("document", textBytes);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("doc-txt", {
        documentMessage: {
          ...mediaDesc(),
          fileName: "contrato.txt",
          mimetype: "text/plain",
          fileLength: textBytes.length,
        },
      }),
    );
    const txt = await store.analyzeChatMedia(user.id, LIA, "doc-txt", {});
    expect(txt.text).toContain("Arquivo: contrato.txt");
    expect(txt.text).toContain("Tipo: text/plain");
    expect(txt.text).toContain(`Tamanho: ${textBytes.length} bytes`);
    expect(txt.text).toContain("conteúdo do contrato");
    expect(wuz.downloads).toBe(1);

    await store.ingestWebhookEvent(
      user.id,
      liveEvent("doc-grande", {
        documentMessage: {
          ...mediaDesc(),
          fileName: "grande.txt",
          mimetype: "text/plain",
          fileLength: MEDIA_LIMITS.documentTextBytes + 1,
        },
      }),
    );
    const large = await store.analyzeChatMedia(user.id, LIA, "doc-grande", {});
    expect(large.text).toContain("passa de 1 MB e o conteúdo não foi incluído.");
    expect(wuz.downloads).toBe(1);
  });
});

describe.skipIf(!pdftotextOk)("get_media: leitura de PDF com pdftotext", () => {
  async function ingestPdf(id: string, pdf: Buffer, fileName = "contrato.pdf") {
    const store = makeStore();
    const user = await seedConnected(store);
    wuz.mediaByKind.set("document", pdf);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent(id, {
        documentMessage: {
          ...mediaDesc(),
          fileName,
          mimetype: "application/pdf",
          fileLength: pdf.length,
        },
      }),
    );
    return { store, user };
  }

  it("PDF com texto é baixado e devolve conteúdo no cerca de documento", async () => {
    const pdf = makePdf("BT /F1 12 Tf 72 720 Td (Texto do contrato) Tj ET");
    const { store, user } = await ingestPdf("pdf-texto", pdf);
    const analysis = await store.analyzeChatMedia(user.id, LIA, "pdf-texto", {});
    expect(analysis.text).toContain("Texto do contrato");
    expect(analysis.text).toContain("Arquivo: contrato.pdf");
    expect(analysis.text).toContain("<<<DOCUMENTO");
    expect(analysis.text).not.toContain("não é extraído");
    expect(analysis.images).toEqual([]);
    expect(wuz.downloads).toBe(1);
  });

  it("PDF sem texto responde que provavelmente é escaneado", async () => {
    const pdf = makePdf("");
    const { store, user } = await ingestPdf("pdf-vazio", pdf);
    const analysis = await store.analyzeChatMedia(user.id, LIA, "pdf-vazio", {});
    expect(analysis.text).toContain("não tem texto extraível");
    expect(analysis.text).toContain("escaneado");
    expect(analysis.images).toEqual([]);
  });

  it("PDF longo é truncado em 50000 caracteres e omite o sentinela final", async () => {
    const token = escapePdfText("A".repeat(800));
    const repeated = Array.from({ length: 70 }, () => `(${token}) Tj 0 -1.5 Td`).join("\n");
    const pdf = makePdf(`BT /F1 1 Tf 72 780 Td\n${repeated}\n(FIM-SENTINELA) Tj\nET`);
    const { store, user } = await ingestPdf("pdf-longo", pdf);
    const analysis = await store.analyzeChatMedia(user.id, LIA, "pdf-longo", {});
    expect(analysis.text).toContain("O texto foi truncado em 50000 caracteres.");
    expect(analysis.text).not.toContain("FIM-SENTINELA");
  });

  it("PDF corrompido explica sem vazar stderr", async () => {
    const pdf = Buffer.from("not a pdf");
    const { store, user } = await ingestPdf("pdf-corrompido", pdf, "quebrado.pdf");
    const analysis = await store.analyzeChatMedia(user.id, LIA, "pdf-corrompido", {});
    expect(analysis.text).toContain("corrompido");
    expect(analysis.text).not.toContain("trailer");
    expect(analysis.text).not.toContain("pdftotext");
    expect(analysis.images).toEqual([]);
  });

  it("PDF acima de 10 MB não baixa", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("pdf-grande", {
        documentMessage: {
          ...mediaDesc(),
          fileName: "gigante.pdf",
          mimetype: "application/pdf",
          fileLength: MEDIA_LIMITS.pdfBytes + 1,
        },
      }),
    );
    const analysis = await store.analyzeChatMedia(user.id, LIA, "pdf-grande", {});
    expect(analysis.text).toContain("passa do limite de 10 MB");
    expect(analysis.images).toEqual([]);
    expect(wuz.downloads).toBe(0);
  });

  it("mapeia stderr de senha e de corrupção para as frases canônicas", () => {
    expect(pdfFailureMessage("Command Line Error: Incorrect password")).toBe(
      "Este PDF está protegido por senha e o texto não pode ser extraído.",
    );
    expect(pdfFailureMessage("Couldn't find trailer")).toBe(
      "Este PDF está corrompido ou não pôde ser lido.",
    );
  });
});

describe("get_media: erros, limites, concorrência e permissão", () => {
  it("chat bloqueado, inexistente, mensagem ausente e metadados antigos dão erros claros sem download", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await store.setChatPermission(user.id, BOB, "blocked");
    await expect(store.analyzeChatMedia(user.id, BOB, "x", {})).rejects.toThrow("Chat bloqueado ou inexistente.");
    await expect(store.analyzeChatMedia(user.id, "5511900000000@s.whatsapp.net", "x", {})).rejects.toThrow(
      "Chat bloqueado ou inexistente.",
    );

    await store.upsertChat(user.id, { jid: LIA, isGroup: false });
    await expect(store.analyzeChatMedia(user.id, LIA, "nao-existe", {})).rejects.toThrow(
      "Esta mensagem não está mais no cache",
    );

    const now = Date.now();
    const chatHash = store.jidHash(LIA);
    await cache.put(
      {
        userId: user.id,
        chatHash,
        waId: "img-antiga-cache",
        payload: encryptText(
          store.config.messageEncryptionKey,
          JSON.stringify({
            chatJid: LIA,
            waId: "img-antiga-cache",
            senderJid: LIA,
            senderName: "Lia",
            fromMe: false,
            kind: "image",
            text: "[imagem]",
            media: null,
            sentAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 3600_000).toISOString(),
          }),
        ),
        sentAtMs: now,
        expiresAtMs: now + 3600_000,
      },
      200,
    );
    await expect(store.analyzeChatMedia(user.id, LIA, "img-antiga-cache", {})).rejects.toThrow(
      "recebida antes da atualização",
    );

    await store.ingestParsed(user.id, {
      waId: "img-so-mime",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "image",
      text: "[imagem]",
      sentAt: new Date(),
      media: { mimetype: "image/jpeg" },
    });
    await expect(store.analyzeChatMedia(user.id, LIA, "img-so-mime", {})).rejects.toThrow(
      "recebida antes da atualização",
    );
    expect(wuz.downloads).toBe(0);
  });

  it("mensagem não mídia, WhatsApp desconectado e idioma inválido", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await store.ingestParsed(user.id, {
      waId: "txt-1",
      chatJid: LIA,
      senderJid: LIA,
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "só texto",
      sentAt: new Date(),
      media: null,
    });
    await expect(store.analyzeChatMedia(user.id, LIA, "txt-1", {})).rejects.toThrow(
      "Esta mensagem não é uma mídia",
    );
    await expect(store.analyzeChatMedia(user.id, LIA, "txt-1", { language: "pt;rm" })).rejects.toThrow(
      "Idioma inválido. Use um código como pt ou auto.",
    );

    await ingestLiveImage(store, user.id, "img-disc");
    await db.query("UPDATE wa_accounts SET status = 'disconnected' WHERE user_id = $1", [user.id]);
    await expect(store.analyzeChatMedia(user.id, LIA, "img-disc", {})).rejects.toThrow("WhatsApp desconectado.");
    expect(wuz.downloads).toBe(0);
  });

  it("respeita limites antes e depois do download", async () => {
    const store = makeStore(
      { TRANSCRIBE_URL: "http://speaches.test", TRANSCRIBE_PROVIDER: "none" },
      async () => "transcrição",
    );
    const user = await seedConnected(store);

    wuz.mediaByKind.set("image", TINY_JPEG);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("img-grande-desc", {
        imageMessage: { ...mediaDesc(), fileLength: MEDIA_LIMITS.imageBytes + 1 },
      }),
    );
    const reduced = await store.analyzeChatMedia(user.id, LIA, "img-grande-desc", {});
    expect(reduced.images).toHaveLength(1);
    expect(reduced.images[0]?.mimeType).toBe("image/jpeg");
    expect(wuz.downloads).toBe(1);

    await store.ingestWebhookEvent(
      user.id,
      liveEvent("img-acima-teto", {
        imageMessage: { ...mediaDesc(), fileLength: MEDIA_LIMITS.imageDownloadBytes + 1 },
      }),
    );
    await expect(store.analyzeChatMedia(user.id, LIA, "img-acima-teto", {})).rejects.toThrow(
      "passa do limite de 20 MB",
    );
    expect(wuz.downloads).toBe(1);

    await store.ingestWebhookEvent(
      user.id,
      liveEvent("aud-longa", { audioMessage: { ...mediaDesc(), mimetype: "audio/ogg", seconds: 601 } }),
    );
    await expect(store.analyzeChatMedia(user.id, LIA, "aud-longa", {})).rejects.toThrow(
      "passa do limite de 10 minutos ou 16 MB",
    );
    expect(wuz.downloads).toBe(1);

    wuz.mediaByKind.set("image", Buffer.alloc(MEDIA_LIMITS.imageBytes + 1, 0));
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("img-shrink-falha", { imageMessage: { ...mediaDesc(), fileLength: undefined } }),
    );
    await expect(store.analyzeChatMedia(user.id, LIA, "img-shrink-falha", {})).rejects.toThrow(
      "passa do limite de 5 MB e não foi possível reduzi-la",
    );
    expect(wuz.downloads).toBe(2);

    await store.ingestWebhookEvent(
      user.id,
      liveEvent("vid-gigante", {
        videoMessage: { ...mediaDesc(), mimetype: "video/mp4", fileLength: MEDIA_LIMITS.videoBytes + 1 },
      }),
    );
    await expect(store.analyzeChatMedia(user.id, LIA, "vid-gigante", {})).rejects.toThrow(/passa do limite/);
    expect(wuz.downloads).toBe(2);
  });

  it.skipIf(!ffmpegOk)("vídeo acima de 3 minutos não extrai quadros e segue só com a transcrição", async () => {
    const store = makeStore(
      { TRANSCRIBE_URL: "http://speaches.test", TRANSCRIBE_PROVIDER: "none" },
      async () => "bom dia",
    );
    const user = await seedConnected(store);
    wuz.mediaByKind.set("video", videoFixture);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("vid-200", {
        videoMessage: {
          ...mediaDesc(),
          mimetype: "video/mp4",
          seconds: 200,
          fileLength: videoFixture.length,
        },
      }),
    );
    const analysis = await store.analyzeChatMedia(user.id, LIA, "vid-200", {});
    expect(analysis.images).toEqual([]);
    expect(analysis.text).toContain("passa do limite de 3 minutos ou 16 MB para extrair quadros");
    expect(analysis.text).toContain("Transcrição (pt): bom dia");
    expect(readdirSync(mediaTmp)).toEqual([]);
  });

  it("mídia expirada, sessão ausente no WuzAPI e erro genérico são mapeados sem vazar detalhes", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    await ingestLiveImage(store, user.id, "img-erro");
    wuz.downloadMedia = async () => {
      throw new WuzapiError("WuzAPI /chat/downloadimage falhou: 500 failed to download image 403", 500, "/chat/downloadimage");
    };
    await expect(store.analyzeChatMedia(user.id, LIA, "img-erro", {})).rejects.toThrow(
      "Esta mídia expirou nos servidores do WhatsApp e não pode mais ser baixada.",
    );

    wuz.downloadMedia = async () => {
      throw new WuzapiError("WuzAPI /chat/downloadimage falhou: 500 no session", 500, "/chat/downloadimage");
    };
    await expect(store.analyzeChatMedia(user.id, LIA, "img-erro", {})).rejects.toThrow("WhatsApp desconectado.");

    wuz.downloadMedia = async () => {
      throw new Error("boom com https://cdn.example/segredo-abc");
    };
    await expect(store.analyzeChatMedia(user.id, LIA, "img-erro", {})).rejects.toThrow(
      "Não foi possível baixar esta mídia agora. Tente de novo em instantes.",
    );
    try {
      await store.analyzeChatMedia(user.id, LIA, "img-erro", {});
    } catch (error) {
      expect(String(error)).not.toContain("segredo-abc");
    }
  });

  it("serviço de transcrição com HTTP 500 vira falha de transcrição, não indisponível", async () => {
    const store = makeStore({ TRANSCRIBE_URL: "http://speaches.test", TRANSCRIBE_PROVIDER: "none" });
    const user = await seedConnected(store);
    await store.ingestWebhookEvent(
      user.id,
      liveEvent("aud-500", { audioMessage: { ...mediaDesc(), mimetype: "audio/ogg", seconds: 2 } }),
    );
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("erro", { status: 500 }));
    await expect(store.analyzeChatMedia(user.id, LIA, "aud-500", {})).rejects.toThrow(
      "Não foi possível transcrever este áudio agora. Tente de novo em instantes.",
    );
    expect(wuz.downloads).toBe(1);
  });

  it("limita a 2 processamentos simultâneos e libera o slot no final", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    wuz.mediaByKind.set("image", TINY_JPEG);
    await ingestLiveImage(store, user.id, "img-slot");
    process.env.MEDIA_QUEUE_WAIT_MS = "150";
    const release1 = tryAcquireMediaSlot();
    const release2 = tryAcquireMediaSlot();
    expect(release1).toBeTruthy();
    expect(release2).toBeTruthy();
    await expect(store.analyzeChatMedia(user.id, LIA, "img-slot", {})).rejects.toThrow(
      "O servidor está ocupado processando outra mídia. Tente de novo em instantes.",
    );
    expect(wuz.downloads).toBe(0);
    delete process.env.MEDIA_QUEUE_WAIT_MS;
    release1!();
    release2!();
    const analysis = await store.analyzeChatMedia(user.id, LIA, "img-slot", {});
    expect(analysis.images).toHaveLength(1);
    expect(wuz.downloads).toBe(1);
  });

  it("MCP nega escopo só de envio e registra telemetria sem dados sensíveis", async () => {
    const store = makeStore();
    const user = await seedConnected(store);
    wuz.mediaByKind.set("image", TINY_JPEG);
    await ingestLiveImage(store, user.id, "img-tel", "legenda-secreta");
    await store.upsertChat(user.id, { jid: BOB, isGroup: false });
    await store.setChatPermission(user.id, BOB, "blocked");
    await startApp(store);

    const readToken = await oauthToken(user.email);
    const ok = await callTool(readToken, "get_media", { chat_id: LIA, message_id: "img-tel" });
    expect(ok.isError).toBeFalsy();
    expect(ok.content.filter((c) => c.type === "image")).toHaveLength(1);

    const blocked = await callTool(readToken, "get_media", { chat_id: BOB, message_id: "nao-importa" });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toBe("Chat bloqueado ou inexistente.");

    const sendOnly = await oauthToken(user.email, "mcp whatsapp.send");
    const denied = await callTool(sendOnly, "get_media", { chat_id: LIA, message_id: "img-tel" });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]?.text).toContain("Escopo insuficiente");

    const rows = await waitForLogs(3);
    expect(rows.some((row) => row.tool_name === "get_media" && row.outcome === "ok" && row.result_count === 1)).toBe(true);
    expect(rows.some((row) => row.tool_name === "get_media" && row.error_code === "chat_blocked_or_missing")).toBe(true);
    expect(rows.some((row) => row.tool_name === "get_media" && row.error_code === "insufficient_scope")).toBe(true);
    const dump = JSON.stringify(rows);
    for (const secret of [
      TINY_JPEG.toString("base64"),
      "chave-secreta-midia",
      "segredo-abc",
      "legenda-secreta",
    ]) {
      expect(dump).not.toContain(secret);
    }
  });
});

describe("privacidade e landing para transcrição local", () => {
  it("landing mostra card de áudio com URL local sem citar Deepgram; privacidade usa Whisper local", async () => {
    const { landingPage, privacyPage, securityPage } = await import("../src/views/public.js");
    const localConfig: AppConfig = loadConfig({
      NODE_ENV: "test",
      MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
      TRANSCRIBE_PROVIDER: "none",
      TRANSCRIBE_URL: "http://transcribe:8000",
    });
    const landing = landingPage(localConfig);
    expect(landing).toContain("Ler imagens, PDFs, áudios e vídeos");
    expect(landing).toContain("Também transcreve áudios, incluindo o dos vídeos");
    expect(landing).not.toMatch(/Deepgram|Whisper/i);
    const privacy = privacyPage(localConfig);
    expect(privacy).toContain("Whisper local (ativo neste servidor)");
    // A data de atualização é fixa no código da página e muda quando a política muda;
    // o teste só garante que ela aparece no formato por extenso em PT-BR.
    expect(privacy).toMatch(
      /Última atualização: (?:[1-9]|[12]\d|3[01]) de (?:janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro) de \d{4}/,
    );
    expect(privacy).toContain("Mídia sob demanda:");
    expect(privacy).not.toMatch(/\bRAM\b/);
    const security = securityPage(localConfig);
    expect(security).toContain("Mídia e áudios");
    expect(security).toContain("tool <code>get_media</code>");
    expect(security).toContain("Whisper local deste servidor");
    expect(security).toContain("São 12 tools");
    expect(security).toContain("<code>manage_tags</code>");
    expect(security).toContain("<code>tag_chats</code>");
    expect(security).toContain("<code>send_feedback</code>");
    expect(security).toContain("Nenhuma tool consegue alterar permissões");
    expect(security).not.toMatch(/\bRAM\b/);

    const externalConfig: AppConfig = { ...localConfig, transcribeUrl: null, transcribeProvider: "deepgram" };
    expect(privacyPage(externalConfig)).toContain("Deepgram (ativo neste servidor)");
    expect(securityPage(externalConfig)).toContain("Deepgram");
  });

  it("TinyASR usa textos próprios de privacidade/MCP, sem detecção automática e com atribuição", async () => {
    const { landingPage, privacyPage, securityPage } = await import("../src/views/public.js");
    const { isTinyAsrTranscriptionUrl } = await import("../src/config.js");
    const tinyConfig: AppConfig = loadConfig({
      NODE_ENV: "test",
      MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
      TRANSCRIBE_PROVIDER: "none",
      TRANSCRIBE_URL: "http://transcribe-tinyasr:8000",
      TRANSCRIBE_LANGUAGE: "auto",
    });
    expect(isTinyAsrTranscriptionUrl(tinyConfig.transcribeUrl)).toBe(true);
    expect(isTinyAsrTranscriptionUrl("http://transcribe:8000")).toBe(false);
    expect(tinyConfig.transcribeLanguage).toBe("auto");
    const landing = landingPage(tinyConfig);
    expect(landing).not.toMatch(/Whisper/i);
    const privacy = privacyPage(tinyConfig);
    expect(privacy).toContain("TinyASR local (ativo neste servidor)");
    expect(privacy).toContain("sem detecção automática de idioma");
    expect(privacy).toContain("YODAS v3 (CC BY 3.0)");
    expect(privacy).toContain("Silero VAD (MIT)");
    expect(privacy).not.toMatch(/Whisper/i);
    expect(privacy).not.toMatch(/\bRAM\b/);
    const security = securityPage(tinyConfig);
    expect(security).toContain("TinyASR local deste servidor");
    expect(security).toContain("sem detecção automática de idioma");
    expect(security).not.toMatch(/Whisper/i);
    expect(security).not.toMatch(/\bRAM\b/);

    const tinyStore = makeStore({
      TRANSCRIBE_URL: "http://transcribe-tinyasr:8000",
      TRANSCRIBE_LANGUAGE: "auto",
    });
    const user = await seedConnected(tinyStore);
    await startApp(tinyStore);
    const token = await oauthToken(user.email);
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = await response.text();
    const dataLine = body.split("\n").find((line) => line.startsWith("data:"));
    const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : body) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const getMedia = parsed.result.tools.find((tool) => tool.name === "get_media");
    expect(getMedia?.description).toContain("o TinyASR não detecta o idioma automaticamente");
    expect(getMedia?.description).not.toContain('"auto" detecta o idioma');
  });
});

