import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "redis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import {
  MEDIA_SEND_BUSY_MESSAGE,
  MEDIA_SEND_LIMITS,
  RedisMediaUploadStore,
  cleanupExpiredMediaFiles,
  createMemoryMediaUploadStore,
  mediaUploadFilePath,
  reencodeOutgoingImage,
  sendOutgoingMedia,
  sha256Base64Url,
  sniffOutgoingMedia,
  verifySha256Base64Url,
  writeMediaUploadFile,
} from "../src/media-send.js";
import { resetMediaSlotsForTests } from "../src/media.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { MCP_TOOL_NAMES } from "../src/mcp.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { WuzapiError } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const ffmpegMock = vi.hoisted(() => ({
  impl: null as null | ((args: string[], input?: Buffer, maxOutputBytes?: number) => Promise<Buffer>),
}));

vi.mock("../src/media.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/media.js")>();
  return {
    ...actual,
    runFfmpeg: (args: string[], input?: Buffer, maxOutputBytes?: number) =>
      ffmpegMock.impl
        ? ffmpegMock.impl(args, input, maxOutputBytes)
        : actual.runFfmpeg(args, input, maxOutputBytes),
  };
});

const fixtureDir = join(tmpdir(), `zapiro-send-media-fixtures-${process.pid}`);
const hasRedisServer = spawnSync("redis-server", ["--version"], { stdio: "ignore" }).status === 0;
let jpegFixture: Buffer;
let jpegWithGpsFixture: Buffer;
let pngFixture: Buffer;
let webpFixture: Buffer;
let pdfFixture: Buffer;

function injectGpsComment(jpeg: Buffer): Buffer {
  const comment = Buffer.from("GPS=-23.5505,-46.6333", "utf8");
  const seg = Buffer.concat([Buffer.from([0xff, 0xfe, (comment.length + 2) >> 8, (comment.length + 2) & 0xff]), comment]);
  return Buffer.concat([jpeg.subarray(0, 2), seg, jpeg.subarray(2)]);
}

beforeAll(() => {
  mkdirSync(fixtureDir, { recursive: true });
  const jpegPath = join(fixtureDir, "tiny.jpg");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=red:s=32x32:d=1", "-frames:v", "1", jpegPath], { stdio: "ignore" });
  jpegFixture = readFileSync(jpegPath);
  jpegWithGpsFixture = injectGpsComment(jpegFixture);

  const pngPath = join(fixtureDir, "tiny.png");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=green:s=32x32:d=1", "-frames:v", "1", pngPath], { stdio: "ignore" });
  pngFixture = readFileSync(pngPath);

  const webpPath = join(fixtureDir, "tiny.webp");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=1", "-frames:v", "1", webpPath], { stdio: "ignore" });
  webpFixture = readFileSync(webpPath);

  pdfFixture = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

let ctx: {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  server: Server;
  base: string;
  mediaTmp: string;
};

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
  ffmpegMock.impl = null;
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const mediaTmp = mkdtempSync(join(tmpdir(), "zapiro-send-media-tmp-"));
  process.env.ZAPIRO_MEDIA_TMP = mediaTmp;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "b".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, wuz, createTranscriber(config), new MemoryMessageCache());
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, server, base, mediaTmp };
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetMediaSlotsForTests();
  ffmpegMock.impl = null;
  delete process.env.ZAPIRO_MEDIA_TMP;
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
  rmSync(ctx.mediaTmp, { recursive: true, force: true });
});

function cookieFor(email: string): string {
  return testAuthCookie(email);
}

async function seedConnected(email = "midia@example.com", phone = "5511999999999") {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, phone);
  ctx.wuz.loggedIn = true;
  ctx.wuz.connected = true;
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  return user;
}

async function addChat(userId: string, jid: string, permission: "reply" | "read" | "blocked" = "reply", name = "Contato Teste") {
  await ctx.store.upsertChat(userId, { jid, name, isGroup: false });
  await ctx.store.setChatPermission(userId, jid, permission);
}

function makeStore(mediaUploads = createMemoryMediaUploadStore(), configOverride?: Partial<ReturnType<typeof loadConfig>>) {
  const config = { ...ctx.store.config, ...(configOverride ?? {}) };
  return new Store(ctx.db, config, ctx.wuz, createTranscriber(config), new MemoryMessageCache(), mediaUploads);
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function oauthToken(email: string, scope = "mcp whatsapp.read whatsapp.send") {
  const registered = await fetch(`${ctx.base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "teste-midia",
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await registered.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const authorize = await fetch(`${ctx.base}/oauth/authorize`, {
    method: "POST",
    headers: {
      cookie: cookieFor(email),
      origin: new URL(ctx.base).origin,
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
        resource: `${ctx.base}/mcp`,
      }).toString(),
    }),
    redirect: "manual",
  });
  const location = authorize.headers.get("location");
  if (!location) throw new Error(`authorize falhou ${authorize.status}`);
  const code = new URL(location).searchParams.get("code");
  const tokenResponse = await fetch(`${ctx.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${ctx.base}/mcp`,
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string };
  if (!tokens.access_token) throw new Error("token falhou");
  return tokens.access_token;
}

function parseMcp(text: string): any {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function mcp(token: string, method: string, params?: unknown) {
  const response = await fetch(`${ctx.base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status, payload: parseMcp(await response.text()) };
}

async function callTool(token: string, name: string, args: unknown) {
  const result = await mcp(token, "tools/call", { name, arguments: args });
  const resultPayload = result.payload.result;
  if (!resultPayload) return { raw: result, isError: true, text: result.payload.error?.message ?? "", content: [] as any[] };
  const first = resultPayload.content?.[0];
  return {
    raw: result,
    isError: Boolean(resultPayload.isError),
    text: first && first.type === "text" ? String(first.text) : "",
    content: resultPayload.content ?? [],
  };
}

function modernEnvelope(clientCapabilities: Record<string, unknown>) {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "teste-moderno", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
  };
}

async function mcpModern(
  token: string,
  method: string,
  params: Record<string, unknown>,
  clientCapabilities: Record<string, unknown> = {},
  extraParams: Record<string, unknown> = {},
) {
  const withMeta = {
    ...params,
    ...extraParams,
    _meta: modernEnvelope(clientCapabilities),
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (method === "tools/call" && typeof params.name === "string") headers["mcp-name"] = params.name;
  const response = await fetch(`${ctx.base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withMeta }),
  });
  const text = await response.text();
  return { status: response.status, payload: parseMcp(text), text };
}

function fileArg(bytes: Buffer, overrides: Record<string, unknown> = {}) {
  return {
    id: "arquivo-1",
    name: "foto.jpg",
    mimeType: "image/jpeg",
    size: bytes.length,
    data: bytes.toString("base64"),
    ...overrides,
  };
}

function uploadedFileNames(): string[] {
  try {
    return readdirSync(join(ctx.mediaTmp, "uploads"));
  } catch {
    return [];
  }
}

async function waitForLogs(minRows: number, timeoutMs = 2500) {
  const start = Date.now();
  for (;;) {
    const result = await ctx.db.query<Record<string, unknown>>("SELECT * FROM mcp_call_log ORDER BY id ASC");
    if (result.rows.length >= minRows || Date.now() - start > timeoutMs) return result.rows;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

describe("magic bytes e reencode", () => {
  it("aceita JPEG/PNG/WebP/PDF e rejeita vazio, SVG, HTML, ZIP, MZ e tipos desconhecidos", () => {
    expect(sniffOutgoingMedia(jpegFixture)?.mime).toBe("image/jpeg");
    expect(sniffOutgoingMedia(pngFixture)?.mime).toBe("image/png");
    expect(sniffOutgoingMedia(webpFixture)?.mime).toBe("image/webp");
    expect(sniffOutgoingMedia(pdfFixture)?.mime).toBe("application/pdf");
    for (const bad of [
      Buffer.alloc(0),
      Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
      Buffer.from("<html><body>oi</body></html>"),
      Buffer.from("PK\x03\x04zip"),
      Buffer.from("MZ\x90\x00exe"),
      Buffer.from("GIF89a"),
    ]) {
      expect(sniffOutgoingMedia(bad)).toBeNull();
    }
  });

  it("remove EXIF/GPS do JPEG, converte WebP para JPEG e mantém PNG como PNG", async () => {
    expect(jpegWithGpsFixture.includes(Buffer.from("GPS="))).toBe(true);
    const outJpeg = await reencodeOutgoingImage(jpegWithGpsFixture, "image/jpeg", "u1");
    expect(sniffOutgoingMedia(outJpeg.bytes)?.mime).toBe("image/jpeg");
    expect(outJpeg.bytes.includes(Buffer.from("GPS="))).toBe(false);
    expect(outJpeg.bytes.includes(Buffer.from([0x45, 0x78, 0x69, 0x66]))).toBe(false);

    const outWebp = await reencodeOutgoingImage(webpFixture, "image/webp", "u1");
    expect(sniffOutgoingMedia(outWebp.bytes)?.mime).toBe("image/jpeg");
    expect(outWebp.mimeType).toBe("image/jpeg");
    expect(outWebp.bytes.length).toBeLessThanOrEqual(MEDIA_SEND_LIMITS.imageBytes);

    const outPng = await reencodeOutgoingImage(pngFixture, "image/png", "u1");
    expect(sniffOutgoingMedia(outPng.bytes)?.mime).toBe("image/png");
    expect(outPng.mimeType).toBe("image/png");
  });

  it("rejeita imagem com dimensões acima do limite antes do ffmpeg", async () => {
    const hugePng = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(hugePng, 0);
    hugePng.writeUInt32BE(13, 8);
    hugePng.write("IHDR", 12, "ascii");
    hugePng.writeUInt32BE(10_001, 16);
    hugePng.writeUInt32BE(100, 20);
    await expect(reencodeOutgoingImage(hugePng, "image/png", "u-dim")).rejects.toThrow(/dimensões grandes demais/);

    const tooManyPixels = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(tooManyPixels, 0);
    tooManyPixels.writeUInt32BE(13, 8);
    tooManyPixels.write("IHDR", 12, "ascii");
    tooManyPixels.writeUInt32BE(8000, 16);
    tooManyPixels.writeUInt32BE(6000, 20);
    await expect(reencodeOutgoingImage(tooManyPixels, "image/png", "u-dim")).rejects.toThrow(/dimensões grandes demais/);
  });

  it("verifica digest SHA-256 base64url de forma estrita", () => {
    const digest = sha256Base64Url(jpegFixture);
    expect(verifySha256Base64Url(jpegFixture, digest)).toBe(true);
    expect(verifySha256Base64Url(jpegFixture, `${digest}=`)).toBe(true);
    expect(verifySha256Base64Url(jpegFixture, sha256Base64Url(pngFixture))).toBe(false);
    expect(verifySha256Base64Url(jpegFixture, "")).toBe(false);
  });

  it("rejeita imagem > 5 MB e PDF > 10 MB antes do WuzAPI", async () => {
    const user = await seedConnected();
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const bigImage = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(MEDIA_SEND_LIMITS.imageBytes - 2)]);
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: jid, bytes: bigImage })).rejects.toThrow(/passa do limite/);
    const bigPdf = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(MEDIA_SEND_LIMITS.pdfBytes - 4)]);
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: jid, bytes: bigPdf })).rejects.toThrow(/passa do limite/);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });

  it("rejeita reencode que cresce além de 5 MB e não envia", async () => {
    const user = await seedConnected();
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    ffmpegMock.impl = async () => Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      Buffer.alloc(MEDIA_SEND_LIMITS.imageBytes - 2),
    ]);
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: jid, bytes: jpegFixture })).rejects.toThrow(/passa do limite/);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });
});

describe("envio de mídia: permissões, limites e travas", () => {
  it("rejeita chat bloqueado, só leitura, desconhecido e WhatsApp desconectado sem chamar WuzAPI", async () => {
    const user = await seedConnected();
    await addChat(user.id, "5511900000001@s.whatsapp.net", "reply");
    await addChat(user.id, "5511900000002@s.whatsapp.net", "read");
    await addChat(user.id, "5511900000003@s.whatsapp.net", "blocked");

    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: "5511900000002@s.whatsapp.net", bytes: pdfFixture })).rejects.toThrow(/Envio bloqueado/);
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: "5511900000003@s.whatsapp.net", bytes: pdfFixture })).rejects.toThrow(/Envio bloqueado/);
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: "5511999999999@s.whatsapp.net", bytes: pdfFixture })).rejects.toThrow(/já existem/);

    await ctx.db.query("UPDATE wa_accounts SET status = 'disconnected' WHERE user_id = $1", [user.id]);
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: "5511900000001@s.whatsapp.net", bytes: pdfFixture })).rejects.toThrow(/WhatsApp desconectado/);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });

  it("aplica lock por usuário: dois envios simultâneos, o segundo recebe a cópia de ocupado", async () => {
    const user = await seedConnected();
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const release = new Promise<void>((resolve) => { releaseResolve = resolve; });
    const original = ctx.wuz.sendImage.bind(ctx.wuz);
    ctx.wuz.sendImage = async (token, input) => {
      enteredResolve();
      await release;
      return original(token, input);
    };
    const first = sendOutgoingMedia(ctx.store, user.id, { chatJid: jid, bytes: jpegFixture });
    await entered;
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: jid, bytes: jpegFixture })).rejects.toThrow(MEDIA_SEND_BUSY_MESSAGE);
    releaseResolve();
    await first;
    expect(ctx.wuz.mediaSent).toHaveLength(1);
  });

  it("limita 10 envios por hora e 30 por dia; arquivo rejeitado não consome vaga", async () => {
    const user = await seedConnected("limites@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);

    let now = Date.now();
    const media = createMemoryMediaUploadStore(() => now);
    const store = makeStore(media);
    const pdf = (n: number) => Buffer.from(`%PDF-1.4\narquivo-${n}\n%%EOF\n`);

    // Rejeitado não consome: 1 inválido + 9 válidos ainda cabem nos 10/h.
    await expect(sendOutgoingMedia(store, user.id, { chatJid: jid, bytes: Buffer.from("<html>x</html>") })).rejects.toThrow(/Tipo de arquivo/);
    for (let i = 0; i < 10; i += 1) {
      await sendOutgoingMedia(store, user.id, { chatJid: jid, bytes: pdf(i) });
    }
    await expect(sendOutgoingMedia(store, user.id, { chatJid: jid, bytes: pdf(10) })).rejects.toThrow(/Limite de envio de mídias/);
    expect(ctx.wuz.mediaSent).toHaveLength(10);

    // Avança 1h entre lotes para testar o limite diário de 30 sem bater na hora antes.
    for (let batch = 1; batch < 3; batch += 1) {
      now += 60 * 60 * 1000 + 1;
      for (let i = 0; i < 10; i += 1) {
        await sendOutgoingMedia(store, user.id, { chatJid: jid, bytes: pdf(batch * 10 + i) });
      }
    }
    expect(ctx.wuz.mediaSent).toHaveLength(30);
    now += 60 * 60 * 1000 + 1;
    await expect(sendOutgoingMedia(store, user.id, { chatJid: jid, bytes: pdf(99) })).rejects.toThrow(/10 por hora e 30 por dia/);
    expect(ctx.wuz.mediaSent).toHaveLength(30);
  });

  it("limita o mesmo arquivo final a 5 conversas em 24h e permite repetir na mesma conversa", async () => {
    const user = await seedConnected("digest@example.com");
    const chats = Array.from({ length: 6 }, (_, i) => `55119000000${String(i + 1).padStart(2, "0")}@s.whatsapp.net`);
    for (const jid of chats) await addChat(user.id, jid);
    for (let i = 0; i < 5; i += 1) {
      await sendOutgoingMedia(ctx.store, user.id, { chatJid: chats[i]!, bytes: pdfFixture });
    }
    await expect(sendOutgoingMedia(ctx.store, user.id, { chatJid: chats[5]!, bytes: pdfFixture }))
      .rejects.toThrow("Limite de 5 conversas para o mesmo arquivo em 24 horas.");
    await sendOutgoingMedia(ctx.store, user.id, { chatJid: chats[0]!, bytes: pdfFixture });
    expect(ctx.wuz.mediaSent).toHaveLength(6);
    const hash = `media:${createHash("sha256").update(pdfFixture).digest("hex")}`;
    const rows = await ctx.db.query<{ content_hash: string }>("SELECT content_hash FROM send_log WHERE user_id = $1", [user.id]);
    expect(rows.rows.length).toBe(6);
    expect(rows.rows.every((row) => row.content_hash === hash)).toBe(true);
    expect(rows.rows.every((row) => !row.content_hash.includes("%PDF"))).toBe(true);
  });

  it("libera o lock só com o token do dono", async () => {
    const media = createMemoryMediaUploadStore();
    const owner = await media.acquireLock("u-lock");
    expect(owner).toBeTruthy();
    expect(await media.acquireLock("u-lock")).toBeNull();
    await media.releaseLock("u-lock", "outro-dono");
    expect(await media.acquireLock("u-lock")).toBeNull();
    await media.releaseLock("u-lock", owner!);
    const nextOwner = await media.acquireLock("u-lock");
    expect(nextOwner).toBeTruthy();
    await media.releaseLock("u-lock", nextOwner!);
  });

  it("rate limit em memória usa janela fixa e retryAfterSeconds em segundos", async () => {
    let now = Date.now();
    const media = createMemoryMediaUploadStore(() => now);
    for (let i = 0; i < MEDIA_SEND_LIMITS.ratePerHour; i += 1) {
      expect((await media.consumeRateLimit("u-rate")).allowed).toBe(true);
    }
    const denied = await media.consumeRateLimit("u-rate");
    expect(denied.allowed).toBe(false);
    expect(denied.window).toBe("hour");
    expect(denied.retryAfterSeconds).toBeGreaterThan(3500);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(3600);
    now += 1000;
    const later = await media.consumeRateLimit("u-rate");
    expect(later.retryAfterSeconds).toBeLessThanOrEqual(denied.retryAfterSeconds);
  });

  it("envia PDF com nome sem caminho e extensão forçada", async () => {
    const user = await seedConnected("nome@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    await sendOutgoingMedia(ctx.store, user.id, {
      chatJid: jid,
      bytes: pdfFixture,
      declaredName: "../segredo/foto.PNG",
      caption: "  contrato\ncom   espaços  ",
    });
    expect(ctx.wuz.mediaSent[0]).toMatchObject({
      kind: "document",
      mime: "application/pdf",
      fileName: "foto.pdf",
      caption: "contrato com espaços",
    });
  });
});

describe("MCP send_media inline", () => {
  it("envia base64 inline com tamanho conferido, digest opcional e rejeita digest divergente", async () => {
    const user = await seedConnected("inline@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);

    const goodDigest = createHash("sha256").update(jpegFixture).digest("base64url");
    const ok = await callTool(token, "send_media", {
      chat_id: jid,
      caption: "foto inline",
      file: fileArg(jpegFixture, { digest: { algorithm: "sha-256", value: goodDigest } }),
    });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text)).toMatchObject({ ok: true, chat_id: jid, kind: "image", mime_type: "image/jpeg" });
    expect(ctx.wuz.mediaSent).toHaveLength(1);
    expect(ctx.wuz.mediaSent[0]).toMatchObject({ kind: "image", mime: "image/jpeg", caption: "foto inline" });

    const mismatch = await callTool(token, "send_media", {
      chat_id: jid,
      file: fileArg(jpegFixture, { id: "tamanho", size: jpegFixture.length + 1 }),
    });
    expect(mismatch.isError).toBe(true);
    expect(ctx.wuz.mediaSent).toHaveLength(1);

    const badDigest = await callTool(token, "send_media", {
      chat_id: jid,
      file: fileArg(jpegFixture, {
        id: "digest-ruim",
        digest: { algorithm: "sha-256", value: sha256Base64Url(pngFixture) },
      }),
    });
    expect(badDigest.isError).toBe(true);
    expect(badDigest.text).toMatch(/SHA-256/);
    expect(ctx.wuz.mediaSent).toHaveLength(1);

    const inlineOversize = await callTool(token, "send_media", {
      chat_id: jid,
      file: fileArg(jpegFixture, { id: "grande", size: MEDIA_SEND_LIMITS.inlineBytes + 1, data: "AA==" }),
    });
    expect(inlineOversize.isError).toBe(true);
    expect(ctx.wuz.mediaSent).toHaveLength(1);
  });

  it("rejeita mimeType mentiroso: HTML/SVG disfarçado de imagem não chega ao WuzAPI", async () => {
    const user = await seedConnected("mentira@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    const result = await callTool(token, "send_media", {
      chat_id: jid,
      file: fileArg(html, { id: "mentira", mimeType: "image/jpeg" }),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Tipo de arquivo/);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });

  it("tools/list expõe x-mcp-file e capabilities anunciam a extensão de arquivos; initialize 2025 continua ok", async () => {
    const user = await seedConnected("tools@example.com");
    const token = await oauthToken(user.email);
    const init = await mcp(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "legado", version: "1.0.0" },
    });
    expect(init.status).toBe(200);
    expect(init.payload.result.capabilities.extensions["io.modelcontextprotocol/files"]).toEqual({
      upload: {},
      maxInlineBytes: MEDIA_SEND_LIMITS.inlineBytes,
    });
    const listed = await mcp(token, "tools/list");
    const tools = listed.payload.result.tools as Array<{ name: string; inputSchema?: any; annotations?: any }>;
    expect(tools.map((tool) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    const sendMedia = tools.find((tool) => tool.name === "send_media")!;
    expect(sendMedia.inputSchema.properties.file["x-mcp-file"]).toEqual({
      accept: ["image/jpeg", "image/png", "image/webp", "application/pdf"],
      maxSize: 10485760,
    });
    expect(sendMedia.annotations.readOnlyHint).toBe(false);
    expect(sendMedia.annotations.openWorldHint).toBe(true);
  });

  it("cliente legado sem capacidade de upload recebe orientação PT-BR para prepare_media_upload", async () => {
    const user = await seedConnected("legado@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const result = await callTool(token, "send_media", {
      chat_id: jid,
      file: { id: "legado-1", mimeType: "image/jpeg", size: 100 },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("prepare_media_upload");
    expect(result.text).toContain("painel");
    expect(result.text).not.toContain("media-upload");
  });
});

describe("MCP 2026-07-28: upload fora de banda", () => {
  const uploadCapabilities = { extensions: { "io.modelcontextprotocol/files": { upload: {} } } };

  it("sem capacidade de upload retorna -32021 e não cria URL; com capacidade retorna input_required e PUT de uso único", async () => {
    const user = await seedConnected("upload@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const file = { id: "upload-arquivo-1", name: "foto.jpg", mimeType: "image/jpeg", size: jpegFixture.length };

    const denied = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "upload", file },
    }, {});
    expect(denied.payload.error.code).toBe(-32021);
    expect(denied.payload.error.data.requiredCapabilities).toEqual({
      extensions: { "io.modelcontextprotocol/files": { upload: {} } },
    });
    expect(JSON.stringify(denied.payload)).not.toContain("/media-upload/");

    const started = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "upload", file },
    }, uploadCapabilities);
    expect(started.payload.error).toBeUndefined();
    const result = started.payload.result;
    expect(result.resultType).toBe("input_required");
    expect(typeof result.requestState).toBe("string");
    const upload = result._meta["io.modelcontextprotocol/files"].uploads[0];
    expect(upload).toMatchObject({
      fileId: file.id,
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      credentials: "omit",
    });
    expect(upload.path).toMatch(/^\/media-upload\//);
    expect(upload.url).toBeUndefined();
    expect(Date.parse(upload.expiresAt)).toBeGreaterThan(Date.now());

    const putUrl = upload.path as string;
    const uploadToken = putUrl.split("/").pop()!;
    const nonce = uploadToken.split(".")[0]!;
    const storedRecord = await ctx.store.mediaUploads.getUpload(nonce);
    expect(storedRecord?.fileId).toBe(file.id);
    expect(storedRecord?.storageId).toBeTruthy();
    expect(storedRecord?.storageId).not.toBe(file.id);
    const firstPut = await fetch(`${ctx.base}${putUrl}`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: jpegFixture,
    });
    expect(firstPut.status).toBe(204);
    expect(uploadedFileNames()).toContain(storedRecord!.storageId);
    expect(uploadedFileNames()).not.toContain(file.id);
    const secondPut = await fetch(`${ctx.base}${putUrl}`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: jpegFixture,
    });
    expect(secondPut.status).toBe(404);

    // Retry: envia uma única vez e o requestState vira replay (-32602) depois.
    const retry = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "upload", file },
    }, uploadCapabilities, { requestState: result.requestState });
    expect(retry.payload.error).toBeUndefined();
    const retryText = retry.payload.result.content[0].text;
    expect(JSON.parse(retryText)).toMatchObject({ ok: true, chat_id: jid, kind: "image" });
    expect(ctx.wuz.mediaSent).toHaveLength(1);

    const replay = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "upload", file },
    }, uploadCapabilities, { requestState: result.requestState });
    expect(replay.payload.error.code).toBe(-32602);
    expect(ctx.wuz.mediaSent).toHaveLength(1);

    // Arquivo temporário foi removido do tmpfs e nunca usou o id do cliente como nome.
    expect(uploadedFileNames()).toHaveLength(0);

    const rows = await waitForLogs(2);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(result.requestState);
    expect(dump).not.toContain(putUrl);
    expect(dump).not.toContain(jpegFixture.toString("base64").slice(0, 40));
    expect(rows.some((row) => row.tool_name === "send_media" && row.outcome === "pending")).toBe(true);
    expect(rows.some((row) => row.tool_name === "send_media" && row.outcome === "ok")).toBe(true);
  });

  it("PUT recusa corpo maior que o declarado com 413 e não deixa arquivo parcial", async () => {
    const user = await seedConnected("put413@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const file = { id: "upload-413", mimeType: "application/pdf", size: 20 };
    const started = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, file },
    }, uploadCapabilities);
    const upload = started.payload.result._meta["io.modelcontextprotocol/files"].uploads[0];
    const putPath = upload.path as string;
    const response = await fetch(`${ctx.base}${putPath}`, {
      method: "PUT",
      headers: { "Content-Type": "application/pdf" },
      body: Buffer.alloc(21, 0x41),
    });
    expect(response.status).toBe(413);
    expect(uploadedFileNames()).toHaveLength(0);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });

  it("requestState de outra conta ou com chat_id divergente é -32602 e não envia", async () => {
    const user = await seedConnected("bind1@example.com");
    const other = await seedConnected("bind2@example.com", "5511888888888");
    const jid = "5511900000001@s.whatsapp.net";
    const otherJid = "5511900000002@s.whatsapp.net";
    await addChat(user.id, jid);
    await addChat(user.id, otherJid);
    await addChat(other.id, jid);
    await addChat(other.id, otherJid);
    const token = await oauthToken(user.email);
    const otherToken = await oauthToken(other.email);
    const file = { id: "upload-bind", mimeType: "application/pdf", size: pdfFixture.length };
    const started = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, file },
    }, uploadCapabilities);
    const requestState = started.payload.result.requestState;
    const upload = started.payload.result._meta["io.modelcontextprotocol/files"].uploads[0];
    const putPath = upload.path as string;
    const put = await fetch(`${ctx.base}${putPath}`, {
      method: "PUT",
      headers: { "Content-Type": "application/pdf" },
      body: pdfFixture,
    });
    expect(put.status).toBe(204);

    const crossUser = await mcpModern(otherToken, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, file },
    }, uploadCapabilities, { requestState });
    expect(crossUser.payload.error.code).toBe(-32602);

    const otherChat = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: otherJid, file },
    }, uploadCapabilities, { requestState });
    expect(otherChat.payload.error.code).toBe(-32602);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });

  it("limita uploads fora de banda pendentes por usuário", async () => {
    const user = await seedConnected("pendentes@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    for (let i = 0; i < MEDIA_SEND_LIMITS.maxPendingUploads; i += 1) {
      const started = await mcpModern(token, "tools/call", {
        name: "send_media",
        arguments: {
          chat_id: jid,
          file: { id: `pendente-${i}`, mimeType: "image/jpeg", size: jpegFixture.length },
        },
      }, uploadCapabilities);
      expect(started.payload.error).toBeUndefined();
      expect(started.payload.result.resultType).toBe("input_required");
    }
    const blocked = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: {
        chat_id: jid,
        file: { id: "pendente-4", mimeType: "image/jpeg", size: jpegFixture.length },
      },
    }, uploadCapabilities);
    expect(blocked.payload.error).toBeUndefined();
    expect(blocked.payload.result.isError).toBe(true);
    expect(blocked.payload.result.content[0].text).toMatch(/Limite de 3 envios de arquivo pendentes/);
    expect(JSON.stringify(blocked.payload)).not.toContain("/media-upload/");
  });

  it("retry com file.data, nome ou digest alterados é -32602 antes de consumir o upload", async () => {
    const user = await seedConnected("retrybind@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const digest = sha256Base64Url(pdfFixture);
    const file = {
      id: "retry-bind",
      name: "doc.pdf",
      mimeType: "application/pdf",
      size: pdfFixture.length,
      digest: { algorithm: "sha-256", value: digest },
    };
    const started = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "retry", file },
    }, uploadCapabilities);
    const requestState = started.payload.result.requestState as string;
    const putPath = started.payload.result._meta["io.modelcontextprotocol/files"].uploads[0].path as string;
    const put = await fetch(`${ctx.base}${putPath}`, {
      method: "PUT",
      headers: { "Content-Type": "application/pdf" },
      body: pdfFixture,
    });
    expect(put.status).toBe(204);

    const withData = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: {
        chat_id: jid,
        caption: "retry",
        file: { ...file, data: pdfFixture.toString("base64") },
      },
    }, uploadCapabilities, { requestState });
    expect(withData.payload.error.code).toBe(-32602);

    const otherName = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "retry", file: { ...file, name: "outro.pdf" } },
    }, uploadCapabilities, { requestState });
    expect(otherName.payload.error.code).toBe(-32602);

    const otherDigest = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: {
        chat_id: jid,
        caption: "retry",
        file: { ...file, digest: { algorithm: "sha-256", value: sha256Base64Url(pngFixture) } },
      },
    }, uploadCapabilities, { requestState });
    expect(otherDigest.payload.error.code).toBe(-32602);
    expect(ctx.wuz.mediaSent).toHaveLength(0);

    const retry = await mcpModern(token, "tools/call", {
      name: "send_media",
      arguments: { chat_id: jid, caption: "retry", file },
    }, uploadCapabilities, { requestState });
    expect(retry.payload.error).toBeUndefined();
    expect(JSON.parse(retry.payload.result.content[0].text)).toMatchObject({ ok: true, kind: "document" });
    expect(ctx.wuz.mediaSent).toHaveLength(1);
  });

  it("logs de send_media não guardam bytes/base64/requestState", async () => {
    const user = await seedConnected("logs@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const result = await callTool(token, "send_media", {
      chat_id: jid,
      caption: "segredo-caption",
      file: fileArg(jpegFixture, { id: "log-inline" }),
    });
    expect(result.isError).toBe(false);
    const rows = await waitForLogs(1);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(jpegFixture.toString("base64").slice(0, 60));
    expect(dump).not.toContain("segredo-caption");
    const sendRows = await ctx.db.query<{ content_hash: string }>("SELECT content_hash FROM send_log WHERE user_id = $1", [user.id]);
    expect(sendRows.rows).toHaveLength(1);
    expect(sendRows.rows[0]!.content_hash).toMatch(/^media:[a-f0-9]{64}$/);
  });
});

describe("prepare_media_upload e página /send-media", () => {
  it("recusa chat sem permissão reply e não cria link", async () => {
    const user = await seedConnected("prep-neg@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid, "read");
    const token = await oauthToken(user.email);
    const denied = await callTool(token, "prepare_media_upload", { chat_id: jid });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/Envio bloqueado/);
    expect(denied.text).not.toContain("/send-media/");
  });

  it("link funciona só para a mesma conta Clerk, envia pelo POST e expira após uso", async () => {
    const user = await seedConnected("dono@example.com");
    const other = await seedConnected("outro@example.com", "5511888888888");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid, "reply", "Maria Silva");
    const token = await oauthToken(user.email);
    const prepared = await callTool(token, "prepare_media_upload", {
      chat_id: jid,
      caption: "legenda do link",
    });
    expect(prepared.isError).toBe(false);
    const { url, expires_in_seconds } = JSON.parse(prepared.text);
    expect(expires_in_seconds).toBe(600);
    expect(url).toContain("/send-media/");
    const path = new URL(url).pathname;

    const loggedOut = await fetch(`${ctx.base}${path}`, { redirect: "manual" });
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/login");
    expect(loggedOut.headers.get("location")).not.toContain(path);
    const returnCookie = loggedOut.headers.get("set-cookie") ?? "";
    expect(returnCookie).toContain("zapiro_return_to=");
    expect(returnCookie).toContain("HttpOnly");
    expect(returnCookie.toLowerCase()).toContain("samesite=lax");

    const ownerCookie = cookieFor(user.email);
    const otherCookie = cookieFor(other.email);
    const pageRes = await fetch(`${ctx.base}${path}`, { headers: { cookie: ownerCookie } });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("cache-control")).toContain("no-store");
    expect(pageRes.headers.get("referrer-policy")).toBe("no-referrer");
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Maria Silva");
    expect(pageHtml).toContain("Enviar");
    expect(pageHtml).toContain("legenda do link");
    expect(pageHtml).not.toContain("5511900000001");

    const forbidden = await fetch(`${ctx.base}${path}`, { headers: { cookie: otherCookie } });
    expect(forbidden.status).toBe(403);
    const forbiddenHtml = await forbidden.text();
    expect(forbiddenHtml).toContain("Este link foi gerado para outra conta.");
    expect(forbiddenHtml).not.toContain("Maria Silva");

    const submit = await fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        origin: new URL(ctx.base).origin,
        "content-type": "image/jpeg",
        "x-zapiro-filename": encodeURIComponent("foto.jpg"),
      },
      body: jpegFixture,
    });
    expect(submit.status).toBe(200);
    const submitJson = (await submit.json()) as { ok: boolean; message: string };
    expect(submitJson).toMatchObject({ ok: true, message: "Arquivo enviado." });
    expect(ctx.wuz.mediaSent).toHaveLength(1);
    expect(ctx.wuz.mediaSent[0]).toMatchObject({ kind: "image", caption: "legenda do link" });

    const reusedGet = await fetch(`${ctx.base}${path}`, { headers: { cookie: ownerCookie } });
    expect(reusedGet.status).toBe(404);
    expect(await reusedGet.text()).toContain("Este link expirou ou já foi usado.");
    const reusedPost = await fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: { cookie: ownerCookie, origin: new URL(ctx.base).origin, "content-type": "image/jpeg" },
      body: jpegFixture,
    });
    expect(reusedPost.status).toBe(404);

    // Token expirado/inexistente também é 404.
    const expired = await fetch(`${ctx.base}/send-media/token-expirado`, { headers: { cookie: ownerCookie } });
    expect(expired.status).toBe(404);
  });

  it("POST /send-media/:token rejeita sem CSRF e painel não tem botão de envio; /api/send-media responde 404", async () => {
    const user = await seedConnected("painel@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid, "reply", "João Painel");
    const cookie = cookieFor(user.email);
    const opaque = ctx.store.opaqueChatId(jid);

    // O painel não expõe mais botão nem modal de envio de arquivo.
    await addChat(user.id, "5511900000002@s.whatsapp.net", "read", "Somente Leitura");
    const panel = await fetch(`${ctx.base}/?tab=conversas`, { headers: { cookie } });
    const panelHtml = await panel.text();
    expect(panelHtml).not.toContain("data-send-media-open");
    expect(panelHtml).not.toContain("send-media-modal");
    expect(panelHtml).not.toContain("Enviar arquivo");
    expect(panelHtml).toContain("João Painel");

    // O link preparado continua protegido por CSRF.
    const token = await oauthToken(user.email);
    const prepared = await callTool(token, "prepare_media_upload", { chat_id: jid });
    expect(prepared.isError).toBe(false);
    const linkPath = new URL(JSON.parse(prepared.text).url).pathname;
    const noCsrf = await fetch(`${ctx.base}${linkPath}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/pdf" },
      body: pdfFixture,
    });
    expect(noCsrf.status).toBe(403);

    const removed = await fetch(`${ctx.base}/api/send-media?chat=${encodeURIComponent(opaque)}`, {
      method: "POST",
      headers: {
        cookie,
        origin: new URL(ctx.base).origin,
        "content-type": "application/pdf",
        "x-zapiro-filename": encodeURIComponent("contrato.pdf"),
      },
      body: pdfFixture,
    });
    expect(removed.status).toBe(404);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
  });

  it("upload_id: não consome enquanto o painel não enviou e informa conclusão depois do envio", async () => {
    const user = await seedConnected("uploadid@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const prepared = await callTool(token, "prepare_media_upload", { chat_id: jid });
    const url = JSON.parse(prepared.text).url as string;
    const uploadId = new URL(url).pathname.split("/").pop()!;

    const pending = await callTool(token, "send_media", { chat_id: jid, upload_id: uploadId });
    expect(pending.isError).toBe(true);
    expect(pending.text).toContain("ainda não foi enviado");
    expect(ctx.wuz.mediaSent).toHaveLength(0);

    const cookie = cookieFor(user.email);
    const pageStillWorks = await fetch(`${ctx.base}/send-media/${uploadId}`, { headers: { cookie } });
    expect(pageStillWorks.status).toBe(200);

    const send = await fetch(`${ctx.base}/send-media/${uploadId}`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/pdf" },
      body: pdfFixture,
    });
    expect(send.status).toBe(200);
    expect(ctx.wuz.mediaSent).toHaveLength(1);

    const done = await callTool(token, "send_media", { chat_id: jid, upload_id: uploadId });
    expect(done.isError).toBe(true);
    expect(done.text).toBe("Este envio já foi concluído.");
    expect(ctx.wuz.mediaSent).toHaveLength(1);
  });

  it("dois POSTs concorrentes no mesmo token só enviam uma vez", async () => {
    const user = await seedConnected("concorrente@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const prepared = await callTool(token, "prepare_media_upload", { chat_id: jid });
    const path = new URL(JSON.parse(prepared.text).url).pathname;
    const cookie = cookieFor(user.email);
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const release = new Promise<void>((resolve) => { releaseResolve = resolve; });
    const original = ctx.wuz.sendImage.bind(ctx.wuz);
    ctx.wuz.sendImage = async (accountToken, input) => {
      enteredResolve();
      await release;
      return original(accountToken, input);
    };
    const headers = {
      cookie,
      origin: new URL(ctx.base).origin,
      "content-type": "image/jpeg",
      "x-zapiro-caption": encodeURIComponent("concorrente"),
    };
    const first = fetch(`${ctx.base}${path}`, { method: "POST", headers, body: jpegFixture });
    await entered;
    const second = await fetch(`${ctx.base}${path}`, { method: "POST", headers, body: jpegFixture });
    expect(second.status).toBe(404);
    releaseResolve();
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(ctx.wuz.mediaSent).toHaveLength(1);
    expect(ctx.wuz.mediaSent[0]).toMatchObject({ caption: "concorrente" });
  });

  it("restaura o token quando a falha ocorre antes do WuzAPI", async () => {
    const user = await seedConnected("restaura@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    const prepared = await callTool(token, "prepare_media_upload", { chat_id: jid });
    const path = new URL(JSON.parse(prepared.text).url).pathname;
    const cookie = cookieFor(user.email);
    const baseHeaders = { cookie, origin: new URL(ctx.base).origin, "content-type": "image/jpeg" };
    const invalid = await fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: baseHeaders,
      body: Buffer.from("<html>nao e imagem</html>"),
    });
    expect(invalid.status).toBe(400);
    expect(ctx.wuz.mediaSent).toHaveLength(0);
    const valid = await fetch(`${ctx.base}${path}`, {
      method: "POST",
      headers: baseHeaders,
      body: jpegFixture,
    });
    expect(valid.status).toBe(200);
    expect(ctx.wuz.mediaSent).toHaveLength(1);
  });

  it("mapeia WuzapiError para mensagem fixa PT-BR sem vazar o corpo do upstream", async () => {
    const user = await seedConnected("wuzapierr@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const token = await oauthToken(user.email);
    ctx.wuz.sendImage = async () => {
      throw new WuzapiError("WuzAPI /chat/send/image falhou: 500 segredo-upstream", 500, "/chat/send/image");
    };
    const result = await callTool(token, "send_media", {
      chat_id: jid,
      file: fileArg(jpegFixture, { id: "erro-upstream" }),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("Não foi possível enviar o arquivo pelo WhatsApp. Tente novamente.");
    expect(result.text).not.toContain("segredo-upstream");

    const cookie = cookieFor(user.email);
    const prepared = await callTool(token, "prepare_media_upload", { chat_id: jid, caption: "erro upstream" });
    expect(prepared.isError).toBe(false);
    const linkPath = new URL(JSON.parse(prepared.text).url).pathname;
    const linked = await fetch(`${ctx.base}${linkPath}`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "image/jpeg" },
      body: jpegFixture,
    });
    expect(linked.status).toBe(502);
    const linkedJson = (await linked.json()) as { error: string };
    expect(linkedJson.error).toBe("Não foi possível enviar o arquivo pelo WhatsApp. Tente novamente.");
    expect(JSON.stringify(linkedJson)).not.toContain("segredo-upstream");
  });
});

describe("rate limit no Redis", () => {
  const describeRedis = hasRedisServer ? describe : describe.skip;

  describeRedis("RedisMediaUploadStore.consumeRateLimit", () => {
    it("usa PEXPIRE em ms, janela fixa e retryAfterSeconds em segundos", async () => {
      const port = await freePort();
      const dir = mkdtempSync(join(tmpdir(), "zapiro-redis-test-"));
      const proc = spawn("redis-server", [
        "--port", String(port),
        "--bind", "127.0.0.1",
        "--save", "",
        "--appendonly", "no",
        "--dir", dir,
      ], { stdio: "ignore" });
      const url = `redis://127.0.0.1:${port}`;
      let store: RedisMediaUploadStore | null = null;
      const admin = createClient({ url });
      admin.on("error", () => undefined);
      try {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          try {
            await new Promise<void>((resolve, reject) => {
              const socket = createConnection({ host: "127.0.0.1", port });
              socket.once("connect", () => { socket.end(); resolve(); });
              socket.once("error", reject);
            });
            break;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        await admin.connect();
        store = await RedisMediaUploadStore.connect(url);
        const userId = "redis-rate-user";
        const HOUR_MS = 60 * 60 * 1000;
        const DAY_MS = 24 * HOUR_MS;
        const hourKey = `zapiro:media:rate:h:${userId}`;
        const dayKey = `zapiro:media:rate:d:${userId}`;

        expect((await store.consumeRateLimit(userId)).allowed).toBe(true);
        const hourPttl = await admin.pTTL(hourKey);
        const dayPttl = await admin.pTTL(dayKey);
        expect(hourPttl).toBeGreaterThan(HOUR_MS - 5000);
        expect(hourPttl).toBeLessThanOrEqual(HOUR_MS);
        expect(dayPttl).toBeGreaterThan(DAY_MS - 5000);
        expect(dayPttl).toBeLessThanOrEqual(DAY_MS);

        await new Promise((resolve) => setTimeout(resolve, 150));
        expect((await store.consumeRateLimit(userId)).allowed).toBe(true);
        const hourPttlAfter = await admin.pTTL(hourKey);
        expect(hourPttlAfter).toBeLessThan(hourPttl);
        expect(hourPttl - hourPttlAfter).toBeGreaterThanOrEqual(100);

        for (let i = 0; i < MEDIA_SEND_LIMITS.ratePerHour - 2; i += 1) {
          expect((await store.consumeRateLimit(userId)).allowed).toBe(true);
        }
        const denied = await store.consumeRateLimit(userId);
        expect(denied.allowed).toBe(false);
        expect(denied.window).toBe("hour");
        expect(denied.retryAfterSeconds).toBeGreaterThan(3500);
        expect(denied.retryAfterSeconds).toBeLessThanOrEqual(3600);
      } finally {
        await admin.quit().catch(() => undefined);
        await store?.close().catch(() => undefined);
        proc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          proc.once("exit", () => resolve());
          setTimeout(resolve, 1000);
        });
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("limpeza de arquivos temporários", () => {
  it("remove uploads antigos com mais de 15 minutos", async () => {
    const user = await seedConnected("limpeza@example.com");
    const jid = "5511900000001@s.whatsapp.net";
    await addChat(user.id, jid);
    const file = await mediaUploadFilePath("arquivo-antigo");
    writeFileSync(file, Buffer.from("x"), { mode: 0o600 });
    const old = new Date(Date.now() - 16 * 60 * 1000);
    utimesSync(file, old, old);
    const fresh = await mediaUploadFilePath("arquivo-novo");
    writeFileSync(fresh, Buffer.from("y"), { mode: 0o600 });
    expect(await cleanupExpiredMediaFiles()).toBeGreaterThanOrEqual(1);
    const names = readdirSync(join(ctx.mediaTmp, "uploads"));
    expect(names).not.toContain("arquivo-antigo");
    expect(names).toContain("arquivo-novo");
  });

  it("cleanupUser remove só o arquivo do próprio usuário (storageId aleatório)", async () => {
    const media = createMemoryMediaUploadStore();
    const storageA = randomBytes(16).toString("base64url");
    const storageB = randomBytes(16).toString("base64url");
    await writeMediaUploadFile(storageA, Buffer.from("a"));
    await writeMediaUploadFile(storageB, Buffer.from("b"));
    const base = { chatJid: "5511900000001@s.whatsapp.net", caption: null, fileId: "mesmo-id", size: 1, mime: "image/jpeg" };
    await media.putUpload("nonce-a", { ...base, userId: "user-a", storageId: storageA, nonce: "nonce-a" }, 600);
    await media.putUpload("nonce-b", { ...base, userId: "user-b", storageId: storageB, nonce: "nonce-b" }, 600);
    await media.cleanupUser("user-a");
    const names = uploadedFileNames();
    expect(names).not.toContain(storageA);
    expect(names).toContain(storageB);
    await media.cleanupUser("user-b");
  });
});
