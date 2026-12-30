import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "redis";
import { randomToken } from "./crypto.js";
import { acquireMediaSlot, mediaTmpDir, MEDIA_BUSY_MESSAGE, runFfmpeg } from "./media.js";
import { assertCanSend, SendBlockedError } from "./send-guard.js";
import type { Store } from "./store.js";

export const MEDIA_SEND_LIMITS = {
  imageBytes: 5 * 1024 * 1024,
  pdfBytes: 10 * 1024 * 1024,
  inlineBytes: 5 * 1024 * 1024,
  captionChars: 1024,
  uploadTtlSeconds: 10 * 60,
  lockSeconds: 300,
  ratePerHour: 10,
  ratePerDay: 30,
  uploadFileMaxAgeMs: 15 * 60 * 1000,
  maxPendingUploads: 3,
  imageMaxSide: 10_000,
  imageMaxPixels: 40_000_000,
} as const;

export const MEDIA_ACCEPTED_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

export const MEDIA_UPLOAD_EXTENSION = "io.modelcontextprotocol/files";

export const MEDIA_SEND_BUSY_MESSAGE = MEDIA_BUSY_MESSAGE;
export const MEDIA_RATE_LIMITED_MESSAGE =
  "Limite de envio de mídias atingido: 10 por hora e 30 por dia. Tente novamente mais tarde.";
export const MEDIA_RECIPIENT_LIMIT_MESSAGE = "Limite de 5 conversas para o mesmo arquivo em 24 horas.";
export const MEDIA_TYPE_REJECTED_MESSAGE =
  "Tipo de arquivo não permitido. Envie uma imagem JPEG, PNG ou WebP, ou um PDF.";
export const MEDIA_TOO_LARGE_MESSAGE =
  "Este arquivo passa do limite de 5 MB para imagens ou 10 MB para PDF.";
export const MEDIA_INLINE_TOO_LARGE_MESSAGE = "Este arquivo passa do limite de 5 MB para envio inline.";
export const MEDIA_DIGEST_MISMATCH_MESSAGE =
  "A verificação SHA-256 do arquivo não confere. Envie o arquivo de novo.";
export const MEDIA_PROCESS_FAILED_MESSAGE = "Não foi possível processar este arquivo neste servidor.";
export const MEDIA_IMAGE_DIMENSIONS_MESSAGE = "Esta imagem tem dimensões grandes demais para ser enviada.";
export const MEDIA_WUZAPI_FAILED_MESSAGE =
  "Não foi possível enviar o arquivo pelo WhatsApp. Tente novamente.";
export const MEDIA_PENDING_LIMIT_MESSAGE =
  "Limite de 3 envios de arquivo pendentes. Conclua ou aguarde os links expirarem antes de iniciar outro.";

export type OutgoingImageMime = "image/jpeg" | "image/png" | "image/webp";
export type OutgoingMediaMime = OutgoingImageMime | "application/pdf";

export interface SniffedOutgoingMedia {
  kind: "image" | "document";
  mime: OutgoingMediaMime;
  extension: ".jpg" | ".png" | ".webp" | ".pdf";
}

export type MediaSendWindow = "hour" | "day";

export interface MediaRateLimitResult {
  allowed: boolean;
  window?: MediaSendWindow;
  retryAfterSeconds: number;
}

export interface MediaUploadRecord {
  userId: string;
  chatJid: string;
  caption: string | null;
  /** Identificador informado pelo cliente; fica só no registro, nunca no nome do arquivo. */
  fileId: string;
  /** Identificador aleatório gerado pelo servidor para o arquivo no tmpfs. */
  storageId: string;
  name?: string | null;
  size: number;
  mime: string;
  nonce: string;
  digest?: { algorithm: string; value: string } | null;
  uploaded?: boolean;
}

export interface PanelMediaTokenRecord {
  userId: string;
  chatJid: string;
  caption: string | null;
}

export interface PanelMediaDoneRecord extends PanelMediaTokenRecord {
  sentAt: number;
}

export interface PanelTokenClaim {
  record: PanelMediaTokenRecord;
  remainingTtlMs: number;
}

export interface StagedMediaFileRecord extends PanelMediaTokenRecord {
  id: string;
  fileName?: string | null;
  mime?: string | null;
  size?: number;
}

export interface MediaUploadStore {
  readonly kind: "redis" | "memory";
  putUpload(nonce: string, record: MediaUploadRecord, ttlSeconds: number): Promise<void>;
  getUpload(nonce: string): Promise<MediaUploadRecord | null>;
  markUploadUploaded(nonce: string): Promise<boolean>;
  consumeUpload(nonce: string): Promise<MediaUploadRecord | null>;
  putPanelToken(token: string, record: PanelMediaTokenRecord, ttlSeconds: number): Promise<void>;
  getPanelToken(token: string): Promise<PanelMediaTokenRecord | null>;
  claimPanelToken(token: string): Promise<PanelTokenClaim | null>;
  consumePanelToken(token: string): Promise<PanelMediaTokenRecord | null>;
  restorePanelToken(token: string, record: PanelMediaTokenRecord, remainingTtlMs: number): Promise<void>;
  countPendingUploads(userId: string): Promise<number>;
  putPanelDone(token: string, record: PanelMediaDoneRecord, ttlSeconds?: number): Promise<void>;
  getPanelDone(token: string): Promise<PanelMediaDoneRecord | null>;
  putStagedFile(id: string, record: StagedMediaFileRecord, ttlSeconds: number): Promise<void>;
  getStagedFile(id: string): Promise<StagedMediaFileRecord | null>;
  consumeStagedFile(id: string): Promise<StagedMediaFileRecord | null>;
  acquireLock(userId: string): Promise<string | null>;
  releaseLock(userId: string, owner: string): Promise<void>;
  checkRateLimit(userId: string): Promise<MediaRateLimitResult>;
  consumeRateLimit(userId: string): Promise<MediaRateLimitResult>;
  cleanupUser(userId: string): Promise<void>;
  close(): Promise<void>;
}

const MEDIA_PREFIX = "zapiro:media:";
const UPLOAD_PREFIX = `${MEDIA_PREFIX}upload:`;
const uploadKey = (nonce: string) => `${UPLOAD_PREFIX}${nonce}`;
const panelKey = (token: string) => `${MEDIA_PREFIX}token:${token}`;
const panelDoneKey = (token: string) => `${MEDIA_PREFIX}done:${token}`;
const stagedKey = (id: string) => `${MEDIA_PREFIX}staged:${id}`;
const lockKey = (userId: string) => `${MEDIA_PREFIX}lock:${userId}`;
const rateHourKey = (userId: string) => `${MEDIA_PREFIX}rate:h:${userId}`;
const rateDayKey = (userId: string) => `${MEDIA_PREFIX}rate:d:${userId}`;
const userIndexKey = (userId: string) => `${MEDIA_PREFIX}u:${userId}`;

const SAFE_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export function isSafeMediaFileId(id: string): boolean {
  return typeof id === "string" && SAFE_ID_RE.test(id) && !id.includes("..") && id !== "." && id !== "..";
}

export function normalizeSendCaption(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  let flattened = "";
  for (const char of value.replace(/[\r\n\u2028\u2029]+/g, " ")) {
    const code = char.charCodeAt(0);
    flattened += code < 0x20 || code === 0x7f ? " " : char;
  }
  const cleaned = flattened.replace(/[ \t]+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > MEDIA_SEND_LIMITS.captionChars
    ? cleaned.slice(0, MEDIA_SEND_LIMITS.captionChars)
    : cleaned;
}

function extensionForMime(mime: OutgoingMediaMime): ".jpg" | ".png" | ".webp" | ".pdf" {
  if (mime === "image/png") return ".png";
  if (mime === "image/webp") return ".webp";
  if (mime === "application/pdf") return ".pdf";
  return ".jpg";
}

/** Nome de documento seguro: só o basename, sem caminho nem caracteres de controle, com extensão forçada pelo tipo final. */
export function outgoingDocumentFileName(declaredName: string | null | undefined, mime: OutgoingMediaMime): string {
  const extension = extensionForMime(mime);
  const fallback = mime === "application/pdf" ? "arquivo.pdf" : `arquivo${extension}`;
  if (typeof declaredName !== "string") return fallback;
  let name = declaredName.replace(/\\/g, "/");
  name = name.slice(name.lastIndexOf("/") + 1);
  let cleaned = "";
  for (const char of name) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || char === "/" || char === "\\") continue;
    cleaned += char;
  }
  cleaned = cleaned.trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  const withoutExtension = cleaned.replace(/\.[^.]{1,12}$/, "");
  const base = (withoutExtension || cleaned).slice(0, 120).trim() || (mime === "application/pdf" ? "arquivo" : "arquivo");
  return `${base}${extension}`;
}

export function sniffOutgoingMedia(bytes: Buffer | Uint8Array): SniffedOutgoingMedia | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length === 0) return null;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: "image", mime: "image/jpeg", extension: ".jpg" };
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { kind: "image", mime: "image/png", extension: ".png" };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { kind: "image", mime: "image/webp", extension: ".webp" };
  }
  // Validação de PDF é apenas de prefixo (%PDF-); o conteúdo não é interpretado aqui.
  if (buf.length >= 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-") {
    return { kind: "document", mime: "application/pdf", extension: ".pdf" };
  }
  return null;
}

export function sha256Base64Url(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64url");
}

export function verifySha256Base64Url(bytes: Buffer | Uint8Array, value: string): boolean {
  if (typeof value !== "string") return false;
  const expected = sha256Base64Url(bytes);
  const actual = value.trim().replace(/=+$/, "");
  if (!actual) return false;
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function mediaContentHash(bytes: Buffer | Uint8Array): string {
  return `media:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function mediaUploadsDir(): string {
  const base = mediaTmpDir();
  const dir = join(base, "uploads");
  // mkdir idempotente + checagem de symlink para nunca escrever fora do tmpfs.
  return dir;
}

function validateUploadsDirStat(stat: Awaited<ReturnType<typeof lstat>>, cause?: unknown): void {
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(MEDIA_PROCESS_FAILED_MESSAGE, cause === undefined ? undefined : { cause });
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && Number(stat.uid) !== uid) throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
  if ((Number(stat.mode) & 0o022) !== 0) throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
}

async function ensureMediaUploadsDir(): Promise<string> {
  const dir = mediaUploadsDir();
  try {
    const stat = await lstat(dir);
    validateUploadsDirStat(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      await mkdir(dir, { mode: 0o700 });
      await chmod(dir, 0o700);
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
    }
    const stat = await lstat(dir);
    validateUploadsDirStat(stat, error);
  }
  return dir;
}

export async function mediaUploadFilePath(id: string): Promise<string> {
  if (!isSafeMediaFileId(id)) throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
  const dir = await ensureMediaUploadsDir();
  return join(dir, id);
}

export async function writeMediaUploadFile(id: string, bytes: Buffer): Promise<string> {
  const file = await mediaUploadFilePath(id);
  await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  return file;
}

export async function readMediaUploadFile(id: string): Promise<Buffer> {
  const file = await mediaUploadFilePath(id);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function deleteMediaUploadFile(id: string): Promise<void> {
  if (!isSafeMediaFileId(id)) return;
  try {
    const file = await mediaUploadFilePath(id);
    await unlink(file).catch(() => undefined);
  } catch {
    // Sem tmpfs disponível: nada a apagar.
  }
}

/** Remove uploads parciais/abandonados com mais de 15 minutos. */
export async function cleanupExpiredMediaFiles(nowMs: number = Date.now()): Promise<number> {
  let dir: string;
  try {
    dir = mediaUploadsDir();
  } catch {
    return 0;
  }
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!isSafeMediaFileId(name)) continue;
    const file = join(dir, name);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (nowMs - stat.mtimeMs > MEDIA_SEND_LIMITS.uploadFileMaxAgeMs) {
        await unlink(file).catch(() => undefined);
        removed += 1;
      }
    } catch {
      // arquivo já removido ou erro transitório: segue.
    }
  }
  return removed;
}

/** Token HMAC de uso único para PUT /media-upload/:token: `<nonce>.<assinatura>`. */
export function mintMediaUploadToken(key: Buffer, nonce: string): string {
  const signature = createHmac("sha256", key).update(`media-upload:${nonce}`).digest("base64url");
  return `${nonce}.${signature}`;
}

export function verifyMediaUploadToken(key: Buffer, token: string): string | null {
  if (typeof token !== "string" || token.length === 0 || token.length > 300) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const nonce = token.slice(0, dot);
  const provided = token.slice(dot + 1);
  if (!isSafeMediaFileId(nonce)) return null;
  const expected = createHmac("sha256", key).update(`media-upload:${nonce}`).digest("base64url");
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return null;
  return timingSafeEqual(left, right) ? nonce : null;
}

function readJpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    if (marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7) return null;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segmentLength;
  }
  return null;
}

function readWebpDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 20) return null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunk = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (size > bytes.length - dataStart) return null;
    if (chunk === "VP8 ") {
      if (size < 10) return null;
      if (bytes[dataStart + 3] !== 0x9d || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2a) {
        return null;
      }
      const width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
      const height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L") {
      if (size < 5 || bytes[dataStart] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(dataStart + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height };
    }
    if (chunk === "VP8X") {
      if (size < 10) return null;
      const width = bytes.readUIntLE(dataStart + 4, 3) + 1;
      const height = bytes.readUIntLE(dataStart + 7, 3) + 1;
      return { width, height };
    }
    offset = dataStart + size + (size & 1);
  }
  return null;
}

function readImageDimensions(bytes: Buffer, mime: OutgoingImageMime): { width: number; height: number } | null {
  if (mime === "image/png") {
    if (bytes.length < 24 || bytes.toString("ascii", 12, 16) !== "IHDR") return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (mime === "image/webp") return readWebpDimensions(bytes);
  return readJpegDimensions(bytes);
}

export async function reencodeOutgoingImage(
  bytes: Buffer,
  mime: OutgoingImageMime,
  userId = "media-send",
): Promise<{ bytes: Buffer; mimeType: "image/jpeg" | "image/png" }> {
  const dimensions = readImageDimensions(bytes, mime);
  if (!dimensions) throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
  if (
    dimensions.width > MEDIA_SEND_LIMITS.imageMaxSide ||
    dimensions.height > MEDIA_SEND_LIMITS.imageMaxSide ||
    dimensions.width * dimensions.height > MEDIA_SEND_LIMITS.imageMaxPixels
  ) {
    throw new Error(MEDIA_IMAGE_DIMENSIONS_MESSAGE);
  }
  const release = await acquireMediaSlot(userId);
  if (!release) throw new Error(MEDIA_SEND_BUSY_MESSAGE);
  try {
    const targetJpeg = mime !== "image/png";
    const args = [
      "-protocol_whitelist",
      "pipe",
      "-f",
      "image2pipe",
      "-i",
      "pipe:0",
      "-map_metadata",
      "-1",
      "-frames:v",
      "1",
      "-an",
      "-f",
      "image2pipe",
      "-vcodec",
      targetJpeg ? "mjpeg" : "png",
      ...(targetJpeg ? ["-q:v", "2"] : []),
      "pipe:1",
    ];
    let output: Buffer;
    try {
      output = await runFfmpeg(args, bytes);
    } catch {
      throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
    }
    if (output.length === 0) {
      output.fill(0);
      throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
    }
    const sniffed = sniffOutgoingMedia(output);
    const expectedMime = targetJpeg ? "image/jpeg" : "image/png";
    if (!sniffed || sniffed.kind !== "image" || sniffed.mime !== expectedMime) {
      output.fill(0);
      throw new Error(MEDIA_PROCESS_FAILED_MESSAGE);
    }
    if (output.length > MEDIA_SEND_LIMITS.imageBytes) {
      output.fill(0);
      throw new Error(MEDIA_TOO_LARGE_MESSAGE);
    }
    return { bytes: output, mimeType: expectedMime };
  } finally {
    release();
  }
}

export async function assertChatCanSend(
  store: Store,
  userId: string,
  chatJid: string,
): Promise<{ jid: string; permission: string }> {
  const chat = await store.getChat(userId, chatJid);
  assertCanSend({
    chatExists: Boolean(chat),
    permission: chat?.permission ?? null,
    distinctRecipientsInWindow: 0,
    alreadySentToThisChat: true,
    maxRecipients: store.config.maxRecipientsPerContent,
  });
  return chat!;
}

export function assertWhatsAppConnected(store: Store, account: Awaited<ReturnType<Store["getAccount"]>>): void {
  if (!account || account.status !== "connected") {
    throw new SendBlockedError("WhatsApp desconectado.", "unknown_chat");
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export async function assertMediaRecipientLimit(
  store: Store,
  userId: string,
  chatJid: string,
  contentHashValue: string,
): Promise<void> {
  const chatHash = store.jidHash(chatJid);
  const windowStart = new Date(Date.now() - DAY_MS).toISOString();
  const recipients = await store.db.query<{ jid_hash: string }>(
    "SELECT DISTINCT jid_hash FROM send_log WHERE user_id = $1 AND content_hash = $2 AND sent_at >= $3",
    [userId, contentHashValue, windowStart],
  );
  const already = recipients.rows.some((row) => row.jid_hash === chatHash);
  assertCanSend({
    chatExists: true,
    permission: "reply",
    distinctRecipientsInWindow: recipients.rows.length,
    alreadySentToThisChat: already,
    maxRecipients: store.config.maxRecipientsPerContent,
    media: true,
  });
}

export interface SendOutgoingMediaInput {
  chatJid: string;
  caption?: string | null;
  bytes: Buffer;
  declaredName?: string | null;
  /** Chamado imediatamente antes da chamada ao WuzAPI (para decidir se o token pode ser restaurado). */
  onWuzapiCall?: () => void;
}

export interface SendOutgoingMediaResult {
  id: string;
  kind: "image" | "document";
  mimeType: OutgoingMediaMime;
  fileName: string | null;
}

export async function sendOutgoingMedia(
  store: Store,
  userId: string,
  input: SendOutgoingMediaInput,
): Promise<SendOutgoingMediaResult> {
  const mediaStore = store.mediaUploads;
  const lockOwner = await mediaStore.acquireLock(userId);
  if (!lockOwner) throw new Error(MEDIA_SEND_BUSY_MESSAGE);
  const owned: Buffer[] = [];
  try {
    const chat = await store.getChat(userId, input.chatJid);
    assertCanSend({
      chatExists: Boolean(chat),
      permission: chat?.permission ?? null,
      distinctRecipientsInWindow: 0,
      alreadySentToThisChat: true,
      maxRecipients: store.config.maxRecipientsPerContent,
    });
    const account = await store.getAccount(userId);
    assertWhatsAppConnected(store, account);

    const source = Buffer.from(input.bytes);
    owned.push(source);
    if (source.length === 0) throw new Error(MEDIA_TYPE_REJECTED_MESSAGE);
    const sniffed = sniffOutgoingMedia(source);
    if (!sniffed) throw new Error(MEDIA_TYPE_REJECTED_MESSAGE);
    if (sniffed.kind === "image" && source.length > MEDIA_SEND_LIMITS.imageBytes) {
      throw new Error(MEDIA_TOO_LARGE_MESSAGE);
    }
    if (sniffed.kind === "document" && source.length > MEDIA_SEND_LIMITS.pdfBytes) {
      throw new Error(MEDIA_TOO_LARGE_MESSAGE);
    }

    let finalBytes: Buffer;
    let finalMime: OutgoingMediaMime;
    let fileName: string | null = null;
    if (sniffed.kind === "image") {
      const reencoded = await reencodeOutgoingImage(source, sniffed.mime as OutgoingImageMime, userId);
      owned.push(reencoded.bytes);
      finalBytes = reencoded.bytes;
      finalMime = reencoded.mimeType;
    } else {
      finalBytes = source;
      finalMime = "application/pdf";
      fileName = outgoingDocumentFileName(input.declaredName, finalMime);
    }

    const hash = mediaContentHash(finalBytes);
    await assertMediaRecipientLimit(store, userId, input.chatJid, hash);

    const rate = await mediaStore.consumeRateLimit(userId);
    if (!rate.allowed) throw new Error(MEDIA_RATE_LIMITED_MESSAGE);

    const caption = normalizeSendCaption(input.caption);
    const sent = await store.sendMedia(userId, input.chatJid, {
      bytes: finalBytes,
      mimeType: finalMime,
      caption,
      fileName,
      onWuzapiCall: input.onWuzapiCall,
    });
    return { id: sent.id, kind: sniffed.kind, mimeType: finalMime, fileName };
  } finally {
    for (const buffer of owned) buffer.fill(0);
    owned.length = 0;
    await mediaStore.releaseLock(userId, lockOwner).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Store em memória (testes/dev)
// ---------------------------------------------------------------------------

interface MemoryEntry {
  value: string;
  expiresAt: number;
}

function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export class MemoryMediaUploadStore implements MediaUploadStore {
  readonly kind = "memory" as const;
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly locks = new Map<string, { owner: string; expiresAt: number }>();
  private readonly rates = new Map<string, { count: number; expiresAt: number }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  private getString(key: string): string | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  private setString(key: string, value: string, ttlMs: number): void {
    if (ttlMs <= 0) return;
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }

  private consumeString(key: string): string | null {
    const value = this.getString(key);
    if (value !== null) this.entries.delete(key);
    return value;
  }

  private async cleanupFileForRecord(value: string): Promise<void> {
    const parsed = parseJson<{ storageId?: unknown; id?: unknown }>(value);
    const storageId = typeof parsed?.storageId === "string"
      ? parsed.storageId
      : typeof parsed?.id === "string"
        ? parsed.id
        : null;
    if (storageId) await deleteMediaUploadFile(storageId);
  }

  async putUpload(nonce: string, record: MediaUploadRecord, ttlSeconds: number): Promise<void> {
    this.setString(uploadKey(nonce), JSON.stringify(record), ttlSeconds * 1000);
  }

  async getUpload(nonce: string): Promise<MediaUploadRecord | null> {
    return parseJson<MediaUploadRecord>(this.getString(uploadKey(nonce)));
  }

  async markUploadUploaded(nonce: string): Promise<boolean> {
    const key = uploadKey(nonce);
    const entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return false;
    }
    const record = parseJson<MediaUploadRecord>(entry.value);
    if (!record) return false;
    entry.value = JSON.stringify({ ...record, uploaded: true });
    return true;
  }

  async consumeUpload(nonce: string): Promise<MediaUploadRecord | null> {
    return parseJson<MediaUploadRecord>(this.consumeString(uploadKey(nonce)));
  }

  async putPanelToken(token: string, record: PanelMediaTokenRecord, ttlSeconds: number): Promise<void> {
    this.setString(panelKey(token), JSON.stringify(record), ttlSeconds * 1000);
  }

  async getPanelToken(token: string): Promise<PanelMediaTokenRecord | null> {
    return parseJson<PanelMediaTokenRecord>(this.getString(panelKey(token)));
  }

  async claimPanelToken(token: string): Promise<PanelTokenClaim | null> {
    const key = panelKey(token);
    const entry = this.entries.get(key);
    if (!entry) return null;
    const now = this.now();
    this.entries.delete(key);
    if (entry.expiresAt <= now) return null;
    const record = parseJson<PanelMediaTokenRecord>(entry.value);
    if (!record) return null;
    return { record, remainingTtlMs: entry.expiresAt - now };
  }

  async consumePanelToken(token: string): Promise<PanelMediaTokenRecord | null> {
    return (await this.claimPanelToken(token))?.record ?? null;
  }

  async restorePanelToken(token: string, record: PanelMediaTokenRecord, remainingTtlMs: number): Promise<void> {
    if (remainingTtlMs <= 0) return;
    const key = panelKey(token);
    const now = this.now();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now) return;
    this.entries.set(key, { value: JSON.stringify(record), expiresAt: now + remainingTtlMs });
  }

  async countPendingUploads(userId: string): Promise<number> {
    const now = this.now();
    let count = 0;
    for (const [key, entry] of [...this.entries]) {
      if (!key.startsWith(UPLOAD_PREFIX)) continue;
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        continue;
      }
      const record = parseJson<MediaUploadRecord>(entry.value);
      if (record?.userId === userId) count += 1;
    }
    return count;
  }

  async putPanelDone(token: string, record: PanelMediaDoneRecord, ttlSeconds = 3600): Promise<void> {
    this.setString(panelDoneKey(token), JSON.stringify(record), ttlSeconds * 1000);
  }

  async getPanelDone(token: string): Promise<PanelMediaDoneRecord | null> {
    return parseJson<PanelMediaDoneRecord>(this.getString(panelDoneKey(token)));
  }

  async putStagedFile(id: string, record: StagedMediaFileRecord, ttlSeconds: number): Promise<void> {
    this.setString(stagedKey(id), JSON.stringify(record), ttlSeconds * 1000);
  }

  async getStagedFile(id: string): Promise<StagedMediaFileRecord | null> {
    return parseJson<StagedMediaFileRecord>(this.getString(stagedKey(id)));
  }

  async consumeStagedFile(id: string): Promise<StagedMediaFileRecord | null> {
    return parseJson<StagedMediaFileRecord>(this.consumeString(stagedKey(id)));
  }

  async acquireLock(userId: string): Promise<string | null> {
    const key = lockKey(userId);
    const now = this.now();
    const existing = this.locks.get(key);
    if (existing !== undefined && existing.expiresAt > now) return null;
    const owner = randomToken(18);
    this.locks.set(key, { owner, expiresAt: now + MEDIA_SEND_LIMITS.lockSeconds * 1000 });
    return owner;
  }

  async releaseLock(userId: string, owner: string): Promise<void> {
    const key = lockKey(userId);
    const existing = this.locks.get(key);
    if (existing && existing.owner === owner) this.locks.delete(key);
  }

  async checkRateLimit(userId: string): Promise<MediaRateLimitResult> {
    const now = this.now();
    const hour = this.rates.get(rateHourKey(userId));
    const day = this.rates.get(rateDayKey(userId));
    const hourCount = hour && hour.expiresAt > now ? hour.count : 0;
    const dayCount = day && day.expiresAt > now ? day.count : 0;
    if (hourCount >= MEDIA_SEND_LIMITS.ratePerHour) {
      return {
        allowed: false,
        window: "hour",
        retryAfterSeconds: Math.max(1, Math.ceil(((hour?.expiresAt ?? now) - now) / 1000)),
      };
    }
    if (dayCount >= MEDIA_SEND_LIMITS.ratePerDay) {
      return {
        allowed: false,
        window: "day",
        retryAfterSeconds: Math.max(1, Math.ceil(((day?.expiresAt ?? now) - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async consumeRateLimit(userId: string): Promise<MediaRateLimitResult> {
    const now = this.now();
    const hourKey = rateHourKey(userId);
    const dayKey = rateDayKey(userId);
    const hour = this.rates.get(hourKey);
    const day = this.rates.get(dayKey);
    const hourCount = hour && hour.expiresAt > now ? hour.count : 0;
    const dayCount = day && day.expiresAt > now ? day.count : 0;
    if (hourCount >= MEDIA_SEND_LIMITS.ratePerHour) {
      return {
        allowed: false,
        window: "hour",
        retryAfterSeconds: Math.max(1, Math.ceil(((hour?.expiresAt ?? now) - now) / 1000)),
      };
    }
    if (dayCount >= MEDIA_SEND_LIMITS.ratePerDay) {
      return {
        allowed: false,
        window: "day",
        retryAfterSeconds: Math.max(1, Math.ceil(((day?.expiresAt ?? now) - now) / 1000)),
      };
    }
    if (hourCount === 0 || !hour || hour.expiresAt <= now) {
      this.rates.set(hourKey, { count: 1, expiresAt: now + HOUR_MS });
    } else {
      hour.count += 1;
    }
    if (dayCount === 0 || !day || day.expiresAt <= now) {
      this.rates.set(dayKey, { count: 1, expiresAt: now + DAY_MS });
    } else {
      day.count += 1;
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async cleanupUser(userId: string): Promise<void> {
    for (const [key, entry] of [...this.entries]) {
      const record = parseJson<{ userId?: unknown }>(entry.value);
      const isUserScoped =
        record?.userId === userId ||
        key.endsWith(`:${userId}`) ||
        key === rateHourKey(userId) ||
        key === rateDayKey(userId);
      if (!isUserScoped) continue;
      await this.cleanupFileForRecord(entry.value);
      this.entries.delete(key);
    }
    this.locks.delete(lockKey(userId));
    this.rates.delete(rateHourKey(userId));
    this.rates.delete(rateDayKey(userId));
  }

  async close(): Promise<void> {}
}

export function createMemoryMediaUploadStore(now: () => number = () => Date.now()): MemoryMediaUploadStore {
  return new MemoryMediaUploadStore(now);
}

// ---------------------------------------------------------------------------
// Redis (produção) — segunda conexão, chaves prefixadas zapiro:media:
// ---------------------------------------------------------------------------

type RedisConn = import("redis").RedisClientType;

/** Repassa apenas metadados mínimos de erro; nunca valores/argumentos de comandos. */
function safeRedisError(error: unknown): string {
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}

export class RedisMediaUploadStore implements MediaUploadStore {
  readonly kind = "redis" as const;
  private constructor(
    private readonly client: RedisConn,
    private readonly now: () => number = () => Date.now(),
  ) {}

  static async connect(url: string): Promise<RedisMediaUploadStore> {
    const client = createClient({
      url,
      socket: {
        connectTimeout: 5000,
        reconnectStrategy: (retries) => Math.min(1000 + retries * 500, 5000),
      },
    });
    client.on("error", (error: unknown) => {
      console.error("redis media: erro de conexão", safeRedisError(error));
    });
    await client.connect();
    return new RedisMediaUploadStore(client);
  }

  private async rememberKey(userId: string, key: string, ttlSeconds: number): Promise<void> {
    const index = userIndexKey(userId);
    await this.client.sAdd(index, key);
    await this.client.expire(index, Math.max(ttlSeconds, 3600));
  }

  private async forgetKey(userId: string, key: string): Promise<void> {
    await this.client.sRem(userIndexKey(userId), key).catch(() => undefined);
  }

  async putUpload(nonce: string, record: MediaUploadRecord, ttlSeconds: number): Promise<void> {
    const key = uploadKey(nonce);
    await this.client.set(key, JSON.stringify(record), { PX: ttlSeconds * 1000 });
    await this.rememberKey(record.userId, key, ttlSeconds);
  }

  async getUpload(nonce: string): Promise<MediaUploadRecord | null> {
    return parseJson<MediaUploadRecord>(await this.client.get(uploadKey(nonce)));
  }

  async markUploadUploaded(nonce: string): Promise<boolean> {
    const key = uploadKey(nonce);
    const value = await this.client.get(key);
    const record = parseJson<MediaUploadRecord>(value);
    if (!record) return false;
    const result = await this.client.set(key, JSON.stringify({ ...record, uploaded: true }), {
      XX: true,
      KEEPTTL: true,
    });
    return result === "OK";
  }

  async consumeUpload(nonce: string): Promise<MediaUploadRecord | null> {
    const key = uploadKey(nonce);
    const value = await this.client.getDel(key);
    const record = parseJson<MediaUploadRecord>(value);
    if (record) await this.forgetKey(record.userId, key);
    return record;
  }

  async putPanelToken(token: string, record: PanelMediaTokenRecord, ttlSeconds: number): Promise<void> {
    const key = panelKey(token);
    await this.client.set(key, JSON.stringify(record), { PX: ttlSeconds * 1000 });
    await this.rememberKey(record.userId, key, ttlSeconds);
  }

  async getPanelToken(token: string): Promise<PanelMediaTokenRecord | null> {
    return parseJson<PanelMediaTokenRecord>(await this.client.get(panelKey(token)));
  }

  async claimPanelToken(token: string): Promise<PanelTokenClaim | null> {
    const key = panelKey(token);
    const script = `
      local value = redis.call('GET', KEYS[1])
      if not value then return nil end
      local ttl = redis.call('PTTL', KEYS[1])
      redis.call('DEL', KEYS[1])
      return {value, ttl}
    `;
    const raw = await this.client.eval(script, { keys: [key], arguments: [] });
    const tuple = Array.isArray(raw) ? raw.map((value) => String(value)) : [];
    const record = parseJson<PanelMediaTokenRecord>(tuple[0]);
    if (!record) return null;
    await this.forgetKey(record.userId, key);
    const remainingTtlMs = Number.parseInt(tuple[1] ?? "0", 10);
    return { record, remainingTtlMs: Number.isFinite(remainingTtlMs) && remainingTtlMs > 0 ? remainingTtlMs : 0 };
  }

  async consumePanelToken(token: string): Promise<PanelMediaTokenRecord | null> {
    return (await this.claimPanelToken(token))?.record ?? null;
  }

  async restorePanelToken(token: string, record: PanelMediaTokenRecord, remainingTtlMs: number): Promise<void> {
    if (remainingTtlMs <= 0) return;
    const key = panelKey(token);
    const px = Math.max(1, Math.ceil(remainingTtlMs));
    const result = await this.client.set(key, JSON.stringify(record), { PX: px, NX: true });
    if (result === "OK") await this.rememberKey(record.userId, key, Math.ceil(px / 1000));
  }

  async countPendingUploads(userId: string): Promise<number> {
    const index = userIndexKey(userId);
    const keys = await this.client.sMembers(index).catch(() => [] as string[]);
    const uploadKeys = keys.filter((key) => key.startsWith(UPLOAD_PREFIX));
    if (uploadKeys.length === 0) return 0;
    const values = await Promise.all(uploadKeys.map((key) => this.client.get(key).catch(() => null)));
    let count = 0;
    for (const value of values) {
      const record = parseJson<MediaUploadRecord>(value);
      if (record?.userId === userId) count += 1;
    }
    return count;
  }

  async putPanelDone(token: string, record: PanelMediaDoneRecord, ttlSeconds = 3600): Promise<void> {
    const key = panelDoneKey(token);
    await this.client.set(key, JSON.stringify(record), { PX: ttlSeconds * 1000 });
    await this.rememberKey(record.userId, key, ttlSeconds);
  }

  async getPanelDone(token: string): Promise<PanelMediaDoneRecord | null> {
    return parseJson<PanelMediaDoneRecord>(await this.client.get(panelDoneKey(token)));
  }

  async putStagedFile(id: string, record: StagedMediaFileRecord, ttlSeconds: number): Promise<void> {
    const key = stagedKey(id);
    await this.client.set(key, JSON.stringify(record), { PX: ttlSeconds * 1000 });
    await this.rememberKey(record.userId, key, ttlSeconds);
  }

  async getStagedFile(id: string): Promise<StagedMediaFileRecord | null> {
    return parseJson<StagedMediaFileRecord>(await this.client.get(stagedKey(id)));
  }

  async consumeStagedFile(id: string): Promise<StagedMediaFileRecord | null> {
    const key = stagedKey(id);
    const record = parseJson<StagedMediaFileRecord>(await this.client.getDel(key));
    if (record) await this.forgetKey(record.userId, key);
    return record;
  }

  async acquireLock(userId: string): Promise<string | null> {
    const owner = randomToken(18);
    const result = await this.client.set(lockKey(userId), owner, {
      NX: true,
      EX: MEDIA_SEND_LIMITS.lockSeconds,
    });
    return result === "OK" ? owner : null;
  }

  async releaseLock(userId: string, owner: string): Promise<void> {
    const script = `
      if redis.call('GET', KEYS[1]) == ARGV[1] then
        return redis.call('DEL', KEYS[1])
      end
      return 0
    `;
    await this.client.eval(script, { keys: [lockKey(userId)], arguments: [owner] }).catch(() => undefined);
  }

  async checkRateLimit(userId: string): Promise<MediaRateLimitResult> {
    const [hourRaw, dayRaw, hourPttl, dayPttl] = await Promise.all([
      this.client.get(rateHourKey(userId)),
      this.client.get(rateDayKey(userId)),
      this.client.pTTL(rateHourKey(userId)),
      this.client.pTTL(rateDayKey(userId)),
    ]);
    const hourCount = Number.parseInt(hourRaw ?? "0", 10) || 0;
    const dayCount = Number.parseInt(dayRaw ?? "0", 10) || 0;
    if (hourCount >= MEDIA_SEND_LIMITS.ratePerHour) {
      return {
        allowed: false,
        window: "hour",
        retryAfterSeconds: Math.max(1, Math.ceil((hourPttl > 0 ? hourPttl : HOUR_MS) / 1000)),
      };
    }
    if (dayCount >= MEDIA_SEND_LIMITS.ratePerDay) {
      return {
        allowed: false,
        window: "day",
        retryAfterSeconds: Math.max(1, Math.ceil((dayPttl > 0 ? dayPttl : DAY_MS) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async consumeRateLimit(userId: string): Promise<MediaRateLimitResult> {
    const hourTtl = HOUR_MS;
    const dayTtl = DAY_MS;
    const script = `
      local hc = tonumber(redis.call('GET', KEYS[1]) or '0')
      local dc = tonumber(redis.call('GET', KEYS[2]) or '0')
      local hmax = tonumber(ARGV[1])
      local dmax = tonumber(ARGV[2])
      local hourTtl = tonumber(ARGV[3])
      local dayTtl = tonumber(ARGV[4])
      if hc >= hmax then
        local ttl = redis.call('PTTL', KEYS[1])
        if ttl < 0 then ttl = hourTtl end
        return {'0', 'hour', tostring(ttl)}
      end
      if dc >= dmax then
        local ttl = redis.call('PTTL', KEYS[2])
        if ttl < 0 then ttl = dayTtl end
        return {'0', 'day', tostring(ttl)}
      end
      redis.call('INCR', KEYS[1])
      if redis.call('PTTL', KEYS[1]) < 0 then
        redis.call('PEXPIRE', KEYS[1], hourTtl)
      end
      redis.call('INCR', KEYS[2])
      if redis.call('PTTL', KEYS[2]) < 0 then
        redis.call('PEXPIRE', KEYS[2], dayTtl)
      end
      return {'1', 'ok', '0'}
    `;
    const raw = await this.client.eval(script, {
      keys: [rateHourKey(userId), rateDayKey(userId)],
      arguments: [
        String(MEDIA_SEND_LIMITS.ratePerHour),
        String(MEDIA_SEND_LIMITS.ratePerDay),
        String(hourTtl),
        String(dayTtl),
      ],
    });
    const tuple = Array.isArray(raw) ? raw.map((value) => String(value)) : [];
    if (tuple[0] === "1") return { allowed: true, retryAfterSeconds: 0 };
    const window = tuple[1] === "day" ? "day" : "hour";
    const retryMs = Number.parseInt(tuple[2] ?? "0", 10);
    const retry = Math.max(1, Math.ceil((Number.isFinite(retryMs) && retryMs > 0 ? retryMs : 1) / 1000));
    return { allowed: false, window, retryAfterSeconds: retry };
  }

  async cleanupUser(userId: string): Promise<void> {
    const index = userIndexKey(userId);
    const keys = await this.client.sMembers(index).catch(() => [] as string[]);
    for (const key of keys) {
      const value = await this.client.get(key).catch(() => null);
      if (value) {
        const parsed = parseJson<{ storageId?: unknown; id?: unknown }>(value);
        const storageId = typeof parsed?.storageId === "string"
          ? parsed.storageId
          : typeof parsed?.id === "string"
            ? parsed.id
            : null;
        if (storageId) await deleteMediaUploadFile(storageId);
      }
      await this.client.del(key).catch(() => undefined);
    }
    const direct = [
      index,
      lockKey(userId),
      rateHourKey(userId),
      rateDayKey(userId),
      panelKey(userId),
      stagedKey(userId),
      uploadKey(userId),
    ];
    await this.client.del(direct).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.client.isOpen) await this.client.close();
  }
}

export async function createMediaUploadStore(redisUrl: string | null): Promise<MediaUploadStore> {
  if (!redisUrl) return createMemoryMediaUploadStore();
  return RedisMediaUploadStore.connect(redisUrl);
}
