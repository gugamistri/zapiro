import { formatPhoneDisplay, isBroadcastJid, isGroupJid, isLidJid, normalizeChatJid } from "./phone.js";
import { mediaPlaceholder } from "./identity.js";
import type { MediaDescriptor } from "./wuzapi.js";

export type MessageKind =
  | "text"
  | "audio"
  | "image"
  | "video"
  | "document"
  | "other"
  | "sticker"
  | "contact"
  | "location"
  | "poll"
  | "event"
  | "call"
  | "unsupported";

export interface ParsedMessage {
  waId: string;
  chatJid: string;
  senderJid: string;
  senderName: string | null;
  fromMe: boolean;
  isGroup: boolean;
  kind: MessageKind;
  text: string;
  sentAt: Date;
  media: MediaDescriptor | null;
  /** Quando preenchido, o evento é uma edição da mensagem original com este ID. */
  editTargetId?: string | null;
  /** Quando preenchido, o evento revoga/apaga a mensagem original com este ID. */
  revokeTargetId?: string | null;
  /** Quando preenchido, o evento é um voto de enquete na mensagem original com este ID. */
  pollVoteTargetId?: string | null;
  /** Opções escolhidas já em texto (quando o WuzAPI enviou selectedOptions). */
  pollVoteOptions?: string[];
  /** Hashes SHA-256 base64 das opções escolhidas. */
  pollVoteHashes?: string[];
  /** Sinaliza que o conteúdo veio de um wrapper editedMessage ou de um evento de edição. */
  edited?: boolean;
  /** Outro identificador da mesma conversa 1:1 (@lid <-> telefone), quando conhecido. */
  altChatJid?: string | null;
  /** Telefone (@s.whatsapp.net) do remetente, quando o Info/SenderAlt traz o par do @lid. */
  senderAltJid?: string | null;
  /** JIDs mencionados em contextInfo.mentionedJID. */
  mentionJids?: string[];
  /** Heurística inicial de menção geral: @all/@todos/@everyone ou nonJIDMentions sem JIDs. */
  mentionAllHint?: boolean;
  /** Assuntos de groupMentions (menção a outro grupo, nunca @all). */
  groupMentionLabels?: string[];
  /** Opções de enquete, para casar hashes de votos na leitura/ingestão. */
  pollOptions?: string[];
  readable?: boolean;
  unsupported?: boolean;
  undecryptable?: boolean;
  /** Chave proto do conteúdo, sem valor, para telemetria/transparência. */
  contentType?: string;
  /** Conteúdo veio de groupMentionedMessage (wrapper) ou do flag IsGroupMentioned; não é @all. */
  groupMentioned?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function pick(obj: Record<string, unknown> | null, ...keys: string[]): unknown {
  if (!obj) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

function str(value: unknown): string {
  return value == null ? "" : String(value);
}

export function unwrapWebhook(body: unknown): { type: string; event: Record<string, unknown>; userToken: string | null } | null {
  const root = asRecord(body);
  if (!root) return null;
  let payload = root;
  if (typeof root.jsonData === "string") {
    try {
      payload = JSON.parse(root.jsonData) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  const type = str(payload.type ?? payload.eventType ?? root.type);
  const baseEvent = asRecord(payload.event) ?? asRecord(payload.data) ?? payload;
  // O WuzAPI 1.1.2 coloca pollVote como irmão de event no postmap do Message
  // (inclusive quando tudo veio dentro de jsonData). Recoloca no evento entregue.
  const pollVote = payload.pollVote ?? root.pollVote;
  const unavailableRequestId =
    payload.UnavailableRequestID ??
    payload.unavailableRequestID ??
    root.UnavailableRequestID ??
    root.unavailableRequestID;
  const event =
    baseEvent &&
    ((pollVote != null && baseEvent.pollVote === undefined) ||
      (unavailableRequestId != null &&
        baseEvent.UnavailableRequestID === undefined &&
        baseEvent.unavailableRequestID === undefined))
      ? {
          ...baseEvent,
          ...(pollVote != null && baseEvent.pollVote === undefined ? { pollVote } : {}),
          ...(unavailableRequestId != null &&
          baseEvent.UnavailableRequestID === undefined &&
          baseEvent.unavailableRequestID === undefined
            ? { UnavailableRequestID: unavailableRequestId }
            : {}),
        }
      : baseEvent;
  const userToken = str(root.token ?? root.userToken ?? payload.token) || null;
  if (!type) return null;
  return { type, event, userToken };
}

function caseVariants(key: string): string[] {
  const variants = [key, key.charAt(0).toUpperCase() + key.slice(1), key.toUpperCase(), key.toLowerCase()];
  return Array.from(new Set(variants));
}

/** Como pick, mas também aceita a primeira letra maiúscula, tudo maiúsculo ou tudo minúsculo. */
function pickLoose(obj: Record<string, unknown> | null, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = pick(obj, ...caseVariants(key));
    if (value !== undefined) return value;
  }
  return undefined;
}

function recordLoose(obj: Record<string, unknown> | null, ...keys: string[]): Record<string, unknown> | null {
  return asRecord(pickLoose(obj, ...keys));
}

function optionalPositiveNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (Number.isNaN(n) || n <= 0) return undefined;
  // Preserva valores enormes (ex.: "1e999" -> Infinity) para que os limites duros recusem o descritor.
  if (!Number.isFinite(n)) return Number.MAX_SAFE_INTEGER;
  return n;
}

const MAX_FILE_NAME_CHARS = 255;
const MAX_URL_CHARS = 2048;

function cleanFileName(value: string): string | undefined {
  const singleLine = value.replace(/[\r\n]+/g, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > MAX_FILE_NAME_CHARS ? singleLine.slice(0, MAX_FILE_NAME_CHARS) : singleLine;
}

function cleanUrlField(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined;
  return trimmed;
}

const MAX_CAPTION_CHARS = 200;

function cleanCaption(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, " ").trim();
  return singleLine.length > MAX_CAPTION_CHARS ? singleLine.slice(0, MAX_CAPTION_CHARS) : singleLine;
}

function mediaFrom(message: Record<string, unknown>, key: string): MediaDescriptor | null {
  const media = recordLoose(message, key);
  if (!media) return null;
  const descriptor: MediaDescriptor = {
    url: cleanUrlField(str(pickLoose(media, "url"))),
    directPath: cleanUrlField(str(pickLoose(media, "directPath"))),
    mimetype: str(pickLoose(media, "mimetype", "mimeType")) || undefined,
    fileSha256: str(pickLoose(media, "fileSha256", "fileSHA256")) || undefined,
    fileEncSha256: str(pickLoose(media, "fileEncSha256", "fileEncSHA256")) || undefined,
    fileLength: optionalPositiveNumber(pickLoose(media, "fileLength")),
    mediaKey: str(pickLoose(media, "mediaKey")) || undefined,
    seconds: optionalPositiveNumber(pickLoose(media, "seconds")),
    fileName: cleanFileName(str(pickLoose(media, "fileName", "title"))),
    pageCount: optionalPositiveNumber(pickLoose(media, "pageCount")),
    width: optionalPositiveNumber(pickLoose(media, "width")),
    height: optionalPositiveNumber(pickLoose(media, "height")),
  };
  const compact = Object.fromEntries(
    Object.entries(descriptor).filter(([, value]) => value !== undefined),
  ) as MediaDescriptor;
  return Object.keys(compact).length > 0 ? compact : null;
}

/** Lê uma chave sem diferenciar caixa (ex.: mentionedJID, mentionedJid, MentionedJID). */
function pickCI(obj: Record<string, unknown> | null, ...keys: string[]): unknown {
  if (!obj) return undefined;
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(obj)) {
    if (wanted.has(key.toLowerCase()) && value !== undefined && value !== null) return value;
  }
  return undefined;
}

/** Converte string, número ou {User, Server} em JID textual. */
function jidFromUnknown(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  const rec = asRecord(value);
  if (!rec) return "";
  const user = pickCI(rec, "user");
  const server = pickCI(rec, "server");
  if ((typeof user === "string" || typeof user === "number") && (typeof server === "string" || typeof server === "number")) {
    return `${String(user)}@${String(server)}`;
  }
  return "";
}

function chooseSenderAlt(senderJid: string, candidates: Array<string | null | undefined>): string | null {
  if (!senderJid) return null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeChatJid(candidate);
    if (!normalized || normalized === senderJid) continue;
    if (isLidJid(senderJid) && normalized.endsWith("@s.whatsapp.net")) return normalized;
    if (!isLidJid(senderJid) && senderJid.endsWith("@s.whatsapp.net") && isLidJid(normalized)) return normalized;
  }
  return null;
}

function parseEventTimestamp(value: unknown): Date {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value;
    const parsed = new Date(ms);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        const parsed = new Date(n < 1e11 ? n * 1000 : n);
        if (!Number.isNaN(parsed.getTime())) return parsed;
      }
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

export interface MentionContext {
  mentionJids: string[];
  groupMentionLabels: string[];
  nonJidMentions: number;
}

function collectContextInfo(context: Record<string, unknown>, out: MentionContext): void {
  const mentioned = pickCI(context, "mentionedJID", "mentionedJid");
  if (Array.isArray(mentioned)) {
    for (const item of mentioned) {
      const raw = jidFromUnknown(item);
      if (!raw || !raw.includes("@")) continue;
      const normalized = normalizeChatJid(raw);
      if (normalized && !out.mentionJids.includes(normalized)) out.mentionJids.push(normalized);
    }
  }
  const groups = pickCI(context, "groupMentions");
  if (Array.isArray(groups)) {
    for (const item of groups) {
      const rec = asRecord(item);
      if (!rec) continue;
      const subject = str(pickCI(rec, "groupSubject")).trim();
      if (subject && !out.groupMentionLabels.includes(subject)) out.groupMentionLabels.push(subject);
    }
  }
  const nonJid = Number(pickCI(context, "nonJIDMentions", "nonJidMentions") ?? 0);
  if (Number.isFinite(nonJid) && nonJid > out.nonJidMentions) out.nonJidMentions = Math.trunc(nonJid);
}

/**
 * Extrai menções de qualquer contextInfo dentro da mensagem, inclusive dentro
 * de wrappers e subtipos conhecidos, sem entrar em quotedMessage (menções da
 * mensagem citada não são desta mensagem).
 */
export function extractMentionContext(rawMessage: Record<string, unknown>): MentionContext {
  const out: MentionContext = { mentionJids: [], groupMentionLabels: [], nonJidMentions: 0 };
  const seen = new Set<Record<string, unknown>>();
  const walk = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || depth > 12) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    const rec = value as Record<string, unknown>;
    if (seen.has(rec)) return;
    seen.add(rec);
    for (const [key, child] of Object.entries(rec)) {
      const lower = key.toLowerCase();
      if (lower === "quotedmessage" || lower === "quotedmessagecontextinfo") continue;
      if (lower === "contextinfo") {
        const context = asRecord(child);
        if (context) collectContextInfo(context, out);
        continue;
      }
      if (child && typeof child === "object") walk(child, depth + 1);
    }
  };
  walk(rawMessage, 0);
  return out;
}

function hasAllMentionText(text: string): boolean {
  return /(^|[^\p{L}\p{N}_])@(all|todos|everyone)\b/iu.test(text);
}

function mentionExtraFields(context: MentionContext, text: string): Partial<ParsedMessage> {
  const textAll = hasAllMentionText(text);
  const mentionAllHint =
    textAll || (context.nonJidMentions > 0 && context.mentionJids.length === 0);
  return {
    ...(context.mentionJids.length > 0 ? { mentionJids: context.mentionJids } : {}),
    ...(context.groupMentionLabels.length > 0 ? { groupMentionLabels: context.groupMentionLabels } : {}),
    ...(mentionAllHint ? { mentionAllHint: true } : {}),
  };
}

interface InfoEnvelope {
  waId: string;
  chatJid: string;
  altChatJid: string | null;
  senderJid: string;
  senderAltJid: string | null;
  senderName: string | null;
  fromMe: boolean;
  isGroup: boolean;
  sentAt: Date;
}

/**
 * Resolve Chat/Sender/alt da mesma forma para Message e UndecryptableMessage,
 * preservando a regra 1:1: só candidatos do lado do contato viram chatJid.
 */
function parseInfoEnvelope(info: Record<string, unknown>, options: { requireId?: boolean } = {}): InfoEnvelope | null {
  const rawChatJid = normalizeChatJid(jidFromUnknown(pick(info, "Chat", "chat")));
  const waId = str(pick(info, "ID", "Id", "id")).trim();
  if (!rawChatJid) return null;
  if (options.requireId !== false && !waId) return null;
  if (isBroadcastJid(rawChatJid)) return null;
  if (isPeerCategory(info)) return null;

  const timestampRaw = pick(info, "Timestamp", "timestamp");
  const sentAt = timestampRaw != null && timestampRaw !== "" ? parseEventTimestamp(timestampRaw) : new Date();
  const isGroup = Boolean(pick(info, "IsGroup", "isGroup")) || isGroupJid(rawChatJid);
  const fromMe = Boolean(pick(info, "IsFromMe", "isFromMe"));
  const senderAlt = normalizeChatJid(jidFromUnknown(pick(info, "SenderAlt", "senderAlt")));
  const recipientAlt = normalizeChatJid(jidFromUnknown(pick(info, "RecipientAlt", "recipientAlt")));
  const chatAlt = normalizeChatJid(jidFromUnknown(pick(info, "ChatAlt", "chatAlt")));
  const senderPn = normalizeChatJid(jidFromUnknown(pick(info, "SenderPN", "senderPN")));
  const recipientPn = normalizeChatJid(jidFromUnknown(pick(info, "RecipientPN", "recipientPN")));
  let chatJid = rawChatJid;
  const contactCandidates = fromMe
    ? [chatAlt, recipientAlt, recipientPn]
    : [chatAlt, senderAlt, senderPn];
  if (!isGroup && isLidJid(rawChatJid)) {
    const phoneJid = contactCandidates.find((candidate) => candidate.endsWith("@s.whatsapp.net"));
    if (phoneJid) chatJid = phoneJid;
  }
  let altChatJid: string | null = null;
  if (!isGroup) {
    const alternate = isLidJid(chatJid)
      ? contactCandidates.find((candidate) => candidate.endsWith("@s.whatsapp.net"))
      : [rawChatJid, ...contactCandidates].find((candidate) => isLidJid(candidate));
    if (alternate && alternate !== chatJid) altChatJid = alternate;
  }
  const senderJid = normalizeChatJid(jidFromUnknown(pick(info, "Sender", "sender", "SenderAlt"))) || chatJid;
  const senderAltJid = chooseSenderAlt(senderJid, [senderAlt, senderPn]);
  const senderName = str(pick(info, "PushName", "pushName")) || null;
  return { waId, chatJid, altChatJid, senderJid, senderAltJid, senderName, fromMe, isGroup, sentAt };
}

// ---------------------------------------------------------------------------
// Desembrulho de wrappers (compartilhado entre Message ao vivo e HistorySync)
// ---------------------------------------------------------------------------

/**
 * Wrappers (normalmente FutureProofMessage) que guardam a mensagem real no campo
 * interno "message". Desembrulhamos recursivamente com limite de profundidade.
 */
const WRAPPER_KEYS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "deviceSentMessage",
  "documentWithCaptionMessage",
  "editedMessage",
  "associatedChildMessage",
  "botForwardedMessage",
  "groupMentionedMessage",
  "lottieStickerMessage",
  "commentMessage",
  "spoilerMessage",
  "botInvokeMessage",
  "audioStickerMessage",
  "pollCreationMessageV4",
  "eventCoverImage",
  "statusMentionMessage",
  "groupStatusMentionMessage",
  "groupStatusMessage",
  "groupStatusMessageV2",
  "questionMessage",
  "questionReplyMessage",
  "limitSharingMessage",
  "botTaskMessage",
  "botGroupParticipantMessage",
  "audioStickerPackMessage",
  "newsletterScheduledMessage",
  "newsletterAdminProfileMessage",
  "newsletterAdminProfileStatusMessage",
  "botPlatformRegistrationSuccessMessage",
  "acp2SettingMessage",
  "statusAddYours",
  "conditionalRevealMessage",
] as const;

const MAX_UNWRAP_DEPTH = 8;

export interface UnwrappedMessage {
  /** Mensagem interna já sem os wrappers. */
  message: Record<string, unknown>;
  /** true se algum wrapper editedMessage foi desembrulhado. */
  edited: boolean;
  /** Alias de edited, para facilitar quem lê o resultado. */
  wasEdited: boolean;
  /** true se algum wrapper groupMentionedMessage foi desembrulhado (menção a outro grupo). */
  groupMentioned: boolean;
}

/** Desembrulha recursivamente wrappers com campo interno "message" (limite de 8 níveis). */
export function unwrapMessage(message: Record<string, unknown>): UnwrappedMessage {
  let current = message;
  let edited = false;
  let groupMentioned = false;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    let next: Record<string, unknown> | null = null;
    for (const key of WRAPPER_KEYS) {
      const wrapper = recordLoose(current, key);
      if (!wrapper) continue;
      const inner = recordLoose(wrapper, "message");
      if (!inner) continue;
      if (key === "editedMessage") edited = true;
      if (key === "groupMentionedMessage") groupMentioned = true;
      next = inner;
      break;
    }
    if (!next) break;
    current = next;
  }
  return { message: current, edited, wasEdited: edited, groupMentioned };
}

// ---------------------------------------------------------------------------
// Classificação de conteúdo e descarte
// ---------------------------------------------------------------------------

interface ContentResult {
  kind: MessageKind;
  text: string;
  media: MediaDescriptor | null;
  readable: boolean;
  unsupported: boolean;
  pollOptions?: string[];
  contentType?: string;
}

function contentResult(
  kind: MessageKind,
  text: string,
  media: MediaDescriptor | null,
  extra: Partial<ContentResult> = {},
): ContentResult {
  const isKnownMedia = kind === "image" || kind === "video" || kind === "document" || kind === "sticker";
  const readable = extra.readable ?? !(kind === "unsupported" || isKnownMedia || kind === "other");
  const unsupported = extra.unsupported ?? kind === "unsupported";
  return { kind, text, media, readable, unsupported, ...extra };
}

/** Tipos de controle que nunca viram mensagem/conteúdo. */
const ALWAYS_DISCARD_CONTENT_KEYS = [
  "reactionMessage",
  "encReactionMessage",
  "keepInChatMessage",
  "pinInChatMessage",
  "pollUpdateMessage",
  "encEventResponseMessage",
  "encCommentMessage",
] as const;

function hasAnyRecordKey(message: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((key) => recordLoose(message, key) !== null);
}

/**
 * senderKeyDistributionMessage/messageContextInfo sozinhos (ou mensagem vazia)
 * não têm conteúdo e são descartados. Acompanhados de conteúdo real, o conteúdo
 * continua sendo classificado normalmente.
 */
const DISCARD_ONLY_KEYS = new Set([
  "senderkeydistributionmessage",
  "fastratchetkeysenderkeydistributionmessage",
]);

function isDiscardOnlyMessage(message: Record<string, unknown>): boolean {
  if (hasAnyRecordKey(message, ALWAYS_DISCARD_CONTENT_KEYS)) return true;
  const relevantKeys = Object.keys(message).filter((key) => key.toLowerCase() !== "messagecontextinfo");
  if (relevantKeys.length === 0) return true;
  if (relevantKeys.every((key) => DISCARD_ONLY_KEYS.has(key.toLowerCase()))) return true;
  return false;
}

function isPeerCategory(info: Record<string, unknown>): boolean {
  return str(pickLoose(info, "category")).trim().toLowerCase() === "peer";
}

function formatEventDate(startTime: unknown): string {
  if (startTime == null || startTime === "") return "";
  let ms: number;
  if (typeof startTime === "number" || (typeof startTime === "string" && /^\d+(\.\d+)?$/.test(startTime.trim()))) {
    const n = Number(startTime);
    if (!Number.isFinite(n) || n <= 0) return "";
    ms = n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  } else if (typeof startTime === "string") {
    const parsed = Date.parse(startTime);
    if (Number.isNaN(parsed)) return "";
    ms = parsed;
  } else {
    return "";
  }
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function coordinateText(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && Number.isFinite(Number(trimmed))) return trimmed;
  }
  return null;
}

function locationLabel(record: Record<string, unknown>, options: { includeCaption?: boolean } = {}): string {
  const parts: string[] = [];
  const add = (value: string): void => {
    const clean = value.trim();
    if (clean && !parts.includes(clean)) parts.push(clean);
  };
  if (options.includeCaption) add(str(pickLoose(record, "caption")));
  add(str(pickLoose(record, "name")));
  add(str(pickLoose(record, "address")));
  const lat = coordinateText(pickLoose(record, "degreesLatitude", "latitude"));
  const lon = coordinateText(pickLoose(record, "degreesLongitude", "longitude"));
  if (lat != null && lon != null) {
    add(`${lat}, ${lon}`);
    add(`https://maps.google.com/?q=${lat},${lon}`);
  }
  return parts.join(" — ");
}

function contactName(record: Record<string, unknown>): string {
  const displayName = str(pickLoose(record, "displayName")).trim();
  if (displayName) return displayName;
  const vcard = str(pickLoose(record, "vcard"));
  const fn = /(?:^|\r?\n)FN(?:;[^:\r\n]*)?:([^\r\n]+)/i.exec(vcard);
  return fn?.[1]?.trim() ?? "";
}

function contactPhone(record: Record<string, unknown>): string | null {
  const vcard = str(pickLoose(record, "vcard"));
  if (!vcard) return null;
  const regex = /(?:^|\r?\n)(?:[^\r\n:]*\.)?TEL(?:;[^:\r\n]*)?:([^\r\n]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(vcard)) !== null) {
    const raw = (match[1] ?? "").replace(/^tel:/i, "").trim();
    const formatted = formatPhoneDisplay(raw);
    if (formatted) return formatted;
  }
  return null;
}

function contactSummary(record: Record<string, unknown>): { name: string; phone: string | null } {
  return { name: contactName(record), phone: contactPhone(record) };
}

/** Procura uma string por nome de chave (sem diferenciar caixa) em objetos aninhados (ex.: wrappers oneof). */
function pickStringDeep(
  record: Record<string, unknown> | null,
  keys: string[],
  depth = 0,
): string {
  if (!record || depth > 3) return "";
  for (const key of keys) {
    const value = pickLoose(record, key);
    if (typeof value === "string" || typeof value === "number") {
      const text = str(value).trim();
      if (text) return text;
    }
  }
  for (const value of Object.values(record)) {
    const inner = asRecord(value);
    if (!inner) continue;
    const found = pickStringDeep(inner, keys, depth + 1);
    if (found) return found;
  }
  return "";
}

function pollDetails(poll: Record<string, unknown>): { question: string; options: string[]; text: string } {
  const question = str(pickLoose(poll, "name", "question", "title")).trim();
  const optionsRaw = pickLoose(poll, "options");
  const options: string[] = [];
  if (Array.isArray(optionsRaw)) {
    for (const rawOption of optionsRaw) {
      const option = asRecord(rawOption);
      const name = str(pickLoose(option, "optionName", "name", "option", "title")).trim();
      if (name) options.push(name);
    }
  }
  let text = "[enquete]";
  if (question) text += ` ${question}`;
  if (options.length > 0) text += ` — opções: ${options.join(", ")}`;
  return { question, options, text };
}

function formatCallDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

function callText(call: Record<string, unknown>): string {
  const isVideoRaw = pickLoose(call, "isVideo", "video");
  const isVideo = typeof isVideoRaw === "boolean" ? isVideoRaw : isVideoRaw == null ? null : Boolean(isVideoRaw);
  const outcomeRaw = pickLoose(call, "callOutcome", "outcome");
  const outcomeText = outcomeRaw == null ? "" : str(outcomeRaw).trim().toUpperCase();
  let outcomeLabel = "";
  if (outcomeText === "1" || outcomeText === "MISSED") outcomeLabel = "perdida";
  else if (outcomeText === "3" || outcomeText === "REJECTED") outcomeLabel = "recusada";
  else if (outcomeText === "2" || outcomeText === "FAILED") outcomeLabel = "falhou";
  else if (
    outcomeText === "6" ||
    outcomeText === "7" ||
    outcomeText === "SILENCED_BY_DND" ||
    outcomeText === "SILENCED_UNKNOWN_CALLER"
  ) {
    outcomeLabel = "silenciada";
  }
  const durationRaw = Number(pickLoose(call, "durationSecs", "duration"));
  const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? formatCallDuration(durationRaw) : "";
  const isConnected = outcomeText === "0" || outcomeText === "CONNECTED" || outcomeText === "";
  let text = "[chamada";
  if (isVideo === true) text += " de vídeo";
  else if (isVideo === false) text += " de voz";
  if (outcomeLabel) text += ` ${outcomeLabel}`;
  if (duration && isConnected) text += `, ${duration}`;
  text += "]";
  return text;
}

function templateText(template: Record<string, unknown>): string {
  const hydrated = recordLoose(template, "hydratedTemplate") ?? template;
  const fromHydrated = pickStringDeep(hydrated, [
    "hydratedContentText",
    "hydratedTitleText",
    "hydratedFooterText",
    "contentText",
  ]);
  if (fromHydrated) return fromHydrated;
  return pickStringDeep(template, ["hydratedContentText", "contentText", "text"]);
}

/**
 * Classificador compartilhado de conteúdo. Devolve null para tipos não
 * reconhecidos (ou sem conteúdo), para que o chamador decida pelo fallback
 * transparente de tipo não suportado.
 */
function classifyKnownContent(message: Record<string, unknown>): ContentResult | null {
  const conversation = str(pickLoose(message, "conversation"));
  if (conversation) return contentResult("text", conversation, null);

  const extended = recordLoose(message, "extendedTextMessage");
  if (extended) {
    const base = str(pickLoose(extended, "text")).trim();
    const title = str(pickLoose(extended, "title")).trim();
    const descriptionRaw = str(pickLoose(extended, "description")).trim();
    const description =
      descriptionRaw.length > 180 ? `${descriptionRaw.slice(0, 177)}...` : descriptionRaw;
    const matched = str(pickLoose(extended, "matchedText")).trim();
    const parts: string[] = [];
    const pushPart = (value: string): void => {
      if (!value) return;
      const lower = value.toLowerCase();
      if (parts.some((part) => part.toLowerCase().includes(lower))) return;
      parts.push(value);
    };
    pushPart(base);
    pushPart(title);
    pushPart(description);
    pushPart(matched);
    if (parts.length > 0) return contentResult("text", parts.join(" — "), null);
  }

  const audio = recordLoose(message, "audioMessage");
  if (audio) {
    const media = mediaFrom(message, "audioMessage");
    const placeholder = mediaPlaceholder({ kind: "audio", text: "", media });
    return contentResult("audio", placeholder.text, media, { readable: false });
  }

  const image = recordLoose(message, "imageMessage");
  if (image) {
    const media = mediaFrom(message, "imageMessage");
    const caption = cleanCaption(str(pickLoose(image, "caption")));
    const placeholder = mediaPlaceholder({ kind: "image", text: "", media, caption });
    return contentResult("image", placeholder.text, media, { readable: false, unsupported: false });
  }

  const video = recordLoose(message, "videoMessage");
  if (video) {
    const media = mediaFrom(message, "videoMessage");
    const caption = cleanCaption(str(pickLoose(video, "caption")));
    const placeholder = mediaPlaceholder({ kind: "video", text: "", media, caption });
    return contentResult("video", placeholder.text, media, { readable: false, unsupported: false });
  }

  const ptv = recordLoose(message, "ptvMessage");
  if (ptv) {
    const media = mediaFrom(message, "ptvMessage");
    const caption = cleanCaption(str(pickLoose(ptv, "caption")));
    const placeholder = mediaPlaceholder({ kind: "video", contentType: "ptvMessage", text: "", media, caption });
    return contentResult("video", placeholder.text, media, {
      readable: false,
      unsupported: false,
      contentType: "ptvMessage",
    });
  }

  const document = recordLoose(message, "documentMessage");
  if (document) {
    const media = mediaFrom(message, "documentMessage");
    const caption = cleanCaption(str(pickLoose(document, "caption")));
    const fileName = cleanFileName(str(pickLoose(document, "fileName", "title"))) ?? "";
    const placeholder = mediaPlaceholder({ kind: "document", text: "", media, caption, fileName });
    return contentResult("document", placeholder.text, media, { readable: false, unsupported: false });
  }

  const sticker = recordLoose(message, "stickerMessage");
  if (sticker) {
    const media = mediaFrom(message, "stickerMessage");
    const caption = cleanCaption(str(pickLoose(sticker, "caption")));
    const placeholder = mediaPlaceholder({ kind: "sticker", text: "", media, caption });
    return contentResult("sticker", placeholder.text, media, {
      readable: false,
      unsupported: false,
    });
  }

  const contact = recordLoose(message, "contactMessage");
  if (contact) {
    const { name, phone } = contactSummary(contact);
    let text = "[contato";
    if (name && phone) text += `: ${name}, ${phone}`;
    else if (name) text += `: ${name}`;
    else if (phone) text += `: ${phone}`;
    text += "]";
    return contentResult("contact", text, null);
  }

  const contactsArray = recordLoose(message, "contactsArrayMessage");
  if (contactsArray) {
    const arrayName = str(pickLoose(contactsArray, "displayName")).trim();
    const contactsRaw = pickLoose(contactsArray, "contacts");
    const labels: string[] = [];
    if (Array.isArray(contactsRaw)) {
      for (const rawContact of contactsRaw) {
        const rec = asRecord(rawContact);
        if (!rec) continue;
        const { name, phone } = contactSummary(rec);
        const label = name && phone ? `${name} (${phone})` : name || phone || "";
        if (label && !labels.includes(label)) labels.push(label);
      }
    }
    let text: string;
    if (labels.length === 0) {
      text = arrayName ? `[contato: ${arrayName}]` : "[contato]";
    } else if (arrayName && !labels.includes(arrayName)) {
      text = `[contatos: ${arrayName} — ${labels.join(", ")}]`;
    } else if (labels.length === 1) {
      text = `[contato: ${labels[0]}]`;
    } else {
      text = `[contatos: ${labels.join(", ")}]`;
    }
    return contentResult("contact", text, null);
  }

  const location = recordLoose(message, "locationMessage");
  if (location) {
    const label = locationLabel(location);
    return contentResult("location", label ? `[localização: ${label}]` : "[localização]", null);
  }

  const liveLocation = recordLoose(message, "liveLocationMessage");
  if (liveLocation) {
    const label = locationLabel(liveLocation, { includeCaption: true });
    return contentResult("location", label ? `[localização ao vivo: ${label}]` : "[localização ao vivo]", null);
  }

  for (const pollKey of [
    "pollCreationMessage",
    "pollCreationMessageV2",
    "pollCreationMessageV3",
    "pollCreationMessageV4",
    "pollCreationMessageV5",
    "pollCreationMessageV6",
  ]) {
    const poll = recordLoose(message, pollKey);
    if (poll) {
      const details = pollDetails(poll);
      return contentResult("poll", details.text, null, { pollOptions: details.options });
    }
  }

  const event = recordLoose(message, "eventMessage");
  if (event) {
    const name = str(pickLoose(event, "name", "title")).trim();
    const date = formatEventDate(pickLoose(event, "startTime"));
    const eventLocation = recordLoose(event, "location");
    const location = eventLocation ? locationLabel(eventLocation) : "";
    const description = str(pickLoose(event, "description")).trim();
    const canceled = Boolean(pickLoose(event, "isCanceled", "is_canceled"));
    const pieces = [name, date, location, description].filter((piece) => Boolean(piece));
    let text = "[evento]";
    if (pieces.length > 0) text += ` ${pieces.join(" — ")}`;
    if (canceled) text += " (cancelado)";
    return contentResult("event", text, null);
  }

  const groupInvite = recordLoose(message, "groupInviteMessage");
  if (groupInvite) {
    const name = str(pickLoose(groupInvite, "groupName")).trim();
    const caption = str(pickLoose(groupInvite, "caption")).trim();
    let text = "[convite de grupo";
    if (name) {
      text += `: ${name}`;
      if (caption && caption !== name) text += ` — ${caption}`;
    } else if (caption) {
      text += `: ${caption}`;
    }
    text += "]";
    return contentResult("text", text, null);
  }

  const buttonsResponse = recordLoose(message, "buttonsResponseMessage");
  if (buttonsResponse) {
    const selected =
      pickStringDeep(buttonsResponse, ["selectedDisplayText"]) ||
      pickStringDeep(buttonsResponse, ["selectedButtonID", "selectedButtonId", "selectedId"]);
    return contentResult("text", selected || "[resposta de botão]", null);
  }

  const listResponse = recordLoose(message, "listResponseMessage");
  if (listResponse) {
    const single = recordLoose(listResponse, "singleSelectReply");
    const selected =
      str(pickLoose(listResponse, "title")) ||
      str(pickLoose(single, "selectedRowID", "selectedRowId")) ||
      str(pickLoose(listResponse, "description"));
    return contentResult("text", selected || "[resposta de lista]", null);
  }

  const templateReply = recordLoose(message, "templateButtonReplyMessage");
  if (templateReply) {
    const selected =
      pickStringDeep(templateReply, ["selectedDisplayText"]) ||
      pickStringDeep(templateReply, ["selectedID", "selectedId"]);
    return contentResult("text", selected || "[resposta de botão de template]", null);
  }

  const interactiveResponse = recordLoose(message, "interactiveResponseMessage");
  if (interactiveResponse) {
    const body = recordLoose(interactiveResponse, "body");
    let selected = str(pickLoose(body, "text")).trim();
    if (!selected) {
      const native = recordLoose(interactiveResponse, "nativeFlowResponseMessage");
      if (native) {
        const paramsRaw = pickLoose(native, "paramsJSON", "paramsJson", "params");
        let short = "";
        if (typeof paramsRaw === "string") {
          try {
            const parsed: unknown = JSON.parse(paramsRaw);
            if (JSON.stringify(parsed).length <= 500) {
              const rec = asRecord(parsed);
              if (rec) short = str(pickLoose(rec, "title", "text", "id")).trim();
            }
          } catch {
            // paramsJSON inválido: usa apenas o nome da ação.
          }
        } else {
          const rec = asRecord(paramsRaw);
          if (rec) short = str(pickLoose(rec, "title", "text", "id")).trim();
        }
        selected = short || str(pickLoose(native, "name")).trim();
      }
    }
    return contentResult("text", selected || "[resposta interativa]", null);
  }

  const buttons = recordLoose(message, "buttonsMessage");
  if (buttons) {
    const text = str(pickLoose(buttons, "contentText", "hydratedContentText")).trim();
    if (text) return contentResult("text", text, null);
  }

  const list = recordLoose(message, "listMessage");
  if (list) {
    const text =
      str(pickLoose(list, "description")) ||
      str(pickLoose(list, "title")) ||
      str(pickLoose(list, "hydratedContentText"));
    if (text) return contentResult("text", text, null);
  }

  const template = recordLoose(message, "templateMessage");
  if (template) {
    const text = templateText(template);
    if (text) return contentResult("text", text, null);
  }

  const interactive = recordLoose(message, "interactiveMessage");
  if (interactive) {
    const body = recordLoose(interactive, "body");
    const text = str(pickLoose(body, "text"));
    if (text) return contentResult("text", text, null);
  }

  const album = recordLoose(message, "albumMessage");
  if (album) {
    const imageRaw = pickLoose(album, "expectedImageCount");
    const videoRaw = pickLoose(album, "expectedVideoCount");
    let countText = "";
    if (imageRaw != null || videoRaw != null) {
      const images = Math.max(0, Math.trunc(Number(imageRaw ?? 0)) || 0);
      const videos = Math.max(0, Math.trunc(Number(videoRaw ?? 0)) || 0);
      countText = ` (${images} ${images === 1 ? "imagem" : "imagens"}, ${videos} ${videos === 1 ? "vídeo" : "vídeos"})`;
    }
    const placeholder = mediaPlaceholder({
      kind: "other",
      contentType: "albumMessage",
      text: "",
      media: null,
      albumCount: countText,
    });
    return contentResult("other", placeholder.text, null, {
      readable: false,
      unsupported: false,
      contentType: "albumMessage",
    });
  }

  const callRecord =
    recordLoose(message, "callLogMesssage") ??
    recordLoose(message, "callLogMessage") ??
    recordLoose(message, "call");
  if (callRecord) {
    return contentResult("call", callText(callRecord), null);
  }

  return null;
}

/** Fallback transparente para placeholder/reveal/secret ou tipo proto desconhecido. */
function classifyUnsupportedContent(message: Record<string, unknown>): ContentResult {
  if (recordLoose(message, "placeholderMessage")) {
    return contentResult(
      "unsupported",
      "[tipo de mensagem não suportado: placeholderMessage]",
      null,
      { contentType: "placeholderMessage", readable: false, unsupported: true },
    );
  }
  if (recordLoose(message, "conditionalRevealMessage")) {
    return contentResult(
      "unsupported",
      "[mensagem com conteúdo oculto — o Zapiro não consegue ler]",
      null,
      { contentType: "conditionalRevealMessage", readable: false, unsupported: true },
    );
  }
  if (recordLoose(message, "secretEncryptedMessage")) {
    return contentResult(
      "unsupported",
      "[mensagem com conteúdo oculto — o Zapiro não consegue ler]",
      null,
      { contentType: "secretEncryptedMessage", readable: false, unsupported: true },
    );
  }
  const key = Object.keys(message).find(
    (name) =>
      name.toLowerCase() !== "messagecontextinfo" &&
      !DISCARD_ONLY_KEYS.has(name.toLowerCase()),
  );
  const text = key
    ? `[tipo de mensagem não suportado: ${key}]`
    : "[tipo de mensagem não suportado]";
  return contentResult("unsupported", text, null, {
    ...(key ? { contentType: key } : {}),
    readable: false,
    unsupported: true,
  });
}

/** Telemetria segura: só nomes das chaves, nunca valores/JIDs/IDs/texto. */
function logUnknownContentKeys(message: Record<string, unknown>): void {
  console.debug("[events] mensagem não reconhecida; chaves de conteúdo:", Object.keys(message));
}

// ---------------------------------------------------------------------------
// Interpretação compartilhada (ao vivo + HistorySync)
// ---------------------------------------------------------------------------

type InterpretedMessage =
  | ({ type: "content"; edited?: boolean } & ContentResult)
  | ({ type: "edit"; targetId: string } & ContentResult)
  | { type: "revoke"; targetId: string };

function isEditProtocolType(value: unknown): boolean {
  if (typeof value === "number") return value === 14;
  const raw = str(value).trim().toUpperCase();
  return raw === "14" || raw === "MESSAGE_EDIT";
}

function isMissingProtocolType(value: unknown): boolean {
  return value == null || (typeof value === "string" && value.trim() === "");
}

function isRevokeProtocolType(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "number") return value === 0;
  const raw = str(value).trim().toUpperCase();
  return raw === "0" || raw === "REVOKE";
}

function appendEditedSuffix(text: string): string {
  return text.endsWith(" (editada)") ? text : `${text} (editada)`;
}

interface InterpretOptions {
  /** true quando o evento já vem desembrulhado pelo whatsmeow com IsEdit=true/Info.Edit=1. */
  eventEdit?: boolean;
  /** Alvo informado em Info.EditTargetID/MsgBotInfo.EditTargetID, quando existir. */
  editTargetId?: string | null;
  /** true quando Info.Edit é 7/8 (revogação pelo remetente/admin). */
  revokeByEditAttr?: boolean;
  /** Permite devolver ação de revogação (usada também no HistorySync). */
  allowRevoke?: boolean;
}

function interpretRawMessage(
  rawMessage: Record<string, unknown>,
  options: InterpretOptions = {},
): InterpretedMessage | null {
  const { message, edited: wrapperEdited } = unwrapMessage(rawMessage);
  const protocol = recordLoose(message, "protocolMessage");

  if (protocol) {
    const key = recordLoose(protocol, "key");
    const keyTarget = str(pickLoose(key, "ID", "id")).trim();
    const protoType = pickLoose(protocol, "type");
    const editedRaw = recordLoose(protocol, "editedMessage");

    if (options.revokeByEditAttr) {
      if (!keyTarget || !options.allowRevoke) return null;
      return { type: "revoke", targetId: keyTarget };
    }

    const typeMissing = isMissingProtocolType(protoType);
    if (isEditProtocolType(protoType) || (typeMissing && editedRaw)) {
      if (!editedRaw) return null;
      const target = keyTarget || str(options.editTargetId ?? "").trim();
      // O conteúdo novo pode vir embrulhado (ex.: ephemeral/documentWithCaption).
      const edited = unwrapMessage(editedRaw).message;
      let content = classifyKnownContent(edited);
      if (!content) {
        if (isDiscardOnlyMessage(edited)) return null;
        logUnknownContentKeys(edited);
        content = classifyUnsupportedContent(edited);
      }
      if (target) return { type: "edit", ...content, targetId: target };
      // Sem alvo conhecido não é ação: grava como conteúdo normal, marcando "(editada)".
      return { type: "content", ...content, text: appendEditedSuffix(content.text), edited: true };
    }
    // type ausente/null/"" é o default REVOKE (0) do proto, desde que não haja editedMessage.
    if (!editedRaw && (typeMissing || isRevokeProtocolType(protoType))) {
      if (!options.allowRevoke || !keyTarget) return null;
      return { type: "revoke", targetId: keyTarget };
    }
    // Demais protocolMessage são descartados sem gravar.
    return null;
  }

  if (options.eventEdit || wrapperEdited) {
    const target = str(options.editTargetId ?? "").trim();
    let content = classifyKnownContent(message);
    if (!content) {
      if (isDiscardOnlyMessage(message)) return null;
      logUnknownContentKeys(message);
      content = classifyUnsupportedContent(message);
    }
    if (target) return { type: "edit", ...content, targetId: target };
    // Sem alvo conhecido não é ação: grava como conteúdo normal, marcando "(editada)".
    return { type: "content", ...content, text: appendEditedSuffix(content.text), edited: true };
  }

  if (isDiscardOnlyMessage(message)) return null;

  const known = classifyKnownContent(message);
  if (known) return { type: "content", ...known };

  logUnknownContentKeys(message);
  return { type: "content", ...classifyUnsupportedContent(message) };
}

function contentFields(content: ContentResult): {
  kind: MessageKind;
  text: string;
  media: MediaDescriptor | null;
  readable: boolean;
  unsupported: boolean;
  pollOptions?: string[];
  contentType?: string;
} {
  return {
    kind: content.kind,
    text: content.text,
    media: content.media,
    readable: content.readable,
    unsupported: content.unsupported,
    ...(content.pollOptions ? { pollOptions: content.pollOptions } : {}),
    ...(content.contentType ? { contentType: content.contentType } : {}),
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" || typeof item === "number") {
      const text = str(item).trim();
      if (text) out.push(text);
    }
  }
  return out;
}

interface PollVotePayload {
  targetId: string;
  options: string[];
  hashes: string[];
}

function extractPollVote(event: Record<string, unknown>): PollVotePayload | null {
  const nested = recordLoose(event, "pollVote");
  const source = nested ?? (pickCI(event, "pollCreationMsgID") != null ? event : null);
  if (!source) return null;
  const targetId = str(pickCI(source, "pollCreationMsgID")).trim();
  if (!targetId) return null;
  return {
    targetId,
    options: stringArray(pickCI(source, "selectedOptions")),
    hashes: stringArray(pickCI(source, "selectedHashesB64", "selectedHashes")),
  };
}

export function parseMessageEvent(event: Record<string, unknown>): ParsedMessage | null {
  const pollVote = extractPollVote(event);
  if (pollVote) {
    const explicitInfo = asRecord(event.Info) ?? asRecord(event.info);
    const rootInfo: Record<string, unknown> | null = explicitInfo ?? {
      Chat: pickLoose(event, "chat"),
      Sender: pickLoose(event, "sender"),
      IsFromMe: pickLoose(event, "isFromMe"),
      Timestamp: pickLoose(event, "timestamp"),
      PushName: pickLoose(event, "pushName"),
    };
    const env = rootInfo ? parseInfoEnvelope(rootInfo, { requireId: false }) : null;
    if (!env) return null;
    return {
      waId: env.waId || pollVote.targetId,
      chatJid: env.chatJid,
      altChatJid: env.altChatJid,
      senderJid: env.senderJid,
      senderAltJid: env.senderAltJid,
      senderName: env.senderName,
      fromMe: env.fromMe,
      isGroup: env.isGroup,
      kind: "poll",
      text: "[voto de enquete]",
      sentAt: env.sentAt,
      media: null,
      readable: true,
      unsupported: false,
      pollVoteTargetId: pollVote.targetId,
      pollVoteOptions: pollVote.options,
      pollVoteHashes: pollVote.hashes,
    };
  }

  const info = asRecord(event.Info) ?? asRecord(event.info);
  const rawMessage = asRecord(event.Message) ?? asRecord(event.message);
  if (!info || !rawMessage) return null;
  const env = parseInfoEnvelope(info);
  if (!env) return null;

  const editAttr = str(pickLoose(info, "Edit")).trim().toUpperCase();
  const revokeByEditAttr = editAttr === "7" || editAttr === "8";
  const eventEdit =
    !revokeByEditAttr &&
    (Boolean(pickLoose(event, "IsEdit")) ||
      Boolean(pickLoose(info, "IsEdit")) ||
      editAttr === "1" ||
      editAttr === "MESSAGE_EDIT");
  const editTargetId =
    pickStringDeep(info, ["editTargetID"]) ||
    pickStringDeep(event, ["editTargetID"]) ||
    null;

  const interpreted = interpretRawMessage(rawMessage, {
    eventEdit,
    editTargetId,
    revokeByEditAttr,
    allowRevoke: true,
  });
  if (!interpreted) return null;

  const groupMentioned =
    unwrapMessage(rawMessage).groupMentioned ||
    Boolean(pickLoose(event, "IsGroupMentioned", "isGroupMentioned")) ||
    Boolean(pickLoose(info, "IsGroupMentioned", "isGroupMentioned"));
  const base = {
    waId: env.waId,
    chatJid: env.chatJid,
    altChatJid: env.altChatJid,
    senderJid: env.senderJid,
    senderAltJid: env.senderAltJid,
    senderName: env.senderName,
    fromMe: env.fromMe,
    isGroup: env.isGroup,
    sentAt: env.sentAt,
    ...(groupMentioned ? { groupMentioned: true } : {}),
  };

  if (interpreted.type === "revoke") {
    return {
      ...base,
      kind: "other",
      text: "[mensagem apagada]",
      media: null,
      readable: true,
      unsupported: false,
      revokeTargetId: interpreted.targetId,
    };
  }

  const mentionFields = mentionExtraFields(extractMentionContext(rawMessage), interpreted.text);
  if (interpreted.type === "edit") {
    return {
      ...base,
      ...contentFields(interpreted),
      ...mentionFields,
      editTargetId: interpreted.targetId,
      edited: true,
    };
  }
  return {
    ...base,
    ...contentFields(interpreted),
    ...mentionFields,
    ...(interpreted.edited ? { edited: true } : {}),
  };
}

/** Evento UndecryptableMessage do whatsmeow: placeholder transparente, sem âncora. */
export function parseUndecryptableEvent(event: Record<string, unknown>): ParsedMessage | null {
  const info = asRecord(event.Info) ?? asRecord(event.info);
  if (!info) return null;
  const env = parseInfoEnvelope(info);
  if (!env) return null;
  return {
    waId: env.waId,
    chatJid: env.chatJid,
    altChatJid: env.altChatJid,
    senderJid: env.senderJid,
    senderAltJid: env.senderAltJid,
    senderName: env.senderName,
    fromMe: env.fromMe,
    isGroup: env.isGroup,
    kind: "unsupported",
    text: "[mensagem não descriptografada — o Zapiro não consegue ler]",
    sentAt: env.sentAt,
    media: null,
    undecryptable: true,
    readable: false,
    unsupported: true,
  };
}

export function stripMediaBytes<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const clone = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  for (const key of ["base64", "Base64", "media", "Media"]) {
    if (key in clone) delete clone[key];
  }
  return clone as T;
}

export interface ParsedPushName {
  jids: string[];
  name: string;
}

export function parsePushNameEvent(event: Record<string, unknown>): ParsedPushName | null {
  const name = str(pick(event, "NewPushName", "newPushName", "PushName", "pushName")).trim();
  if (!name) return null;
  const rawJids = [
    str(pick(event, "JID", "Jid", "jid")),
    str(pick(event, "JIDAlt", "JidAlt", "jidAlt")),
  ]
    .map((jid) => normalizeChatJid(jid))
    .filter((jid) => jid.includes("@") && !isGroupJid(jid) && !jid.endsWith("@broadcast") && !jid.endsWith("@newsletter"));
  const jids = Array.from(new Set(rawJids));
  if (jids.length === 0) return null;
  return { jids, name };
}

// ---------------------------------------------------------------------------
// HistorySync (histórico recente enviado pelo WhatsApp logo após o pareamento)
// ---------------------------------------------------------------------------

export interface ParsedHistoryMessage extends ParsedMessage {
  /** Nome da conversa informado no HistorySync (assunto do grupo ou nome do contato), se houver. */
  chatName: string | null;
  /** O outro identificador da mesma conversa 1:1 (@lid <-> telefone), quando conhecido. */
  altChatJid: string | null;
}

export interface ParsedHistoryConversation {
  chatJid: string;
  /** O outro identificador da mesma conversa 1:1 (@lid <-> telefone), quando conhecido. */
  altChatJid: string | null;
  isGroup: boolean;
  name: string | null;
  /** Última atividade da conversa segundo o celular (conversationTimestamp/lastMsgTimestamp), em ms. */
  lastActivityMs: number | null;
}

export interface ParsedHistorySync {
  /** Tipo do lote (ex.: RECENT, FULL, INITIAL_BOOTSTRAP), quando informado. */
  syncType: string | null;
  messages: ParsedHistoryMessage[];
  /** Conversas do lote, inclusive as que trazem só metadados de última atividade. */
  conversations: ParsedHistoryConversation[];
  /** Mapeamentos @lid -> telefone informados no lote (normalizados). */
  lidToPhone: Map<string, string>;
  /** Push names do lote, indexados por JID normalizado (baixa prioridade em memória). */
  pushNames: Map<string, string>;
}

const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
/** Abaixo disso o timestamp está em segundos (o WhatsApp envia segundos). */
const SECONDS_THRESHOLD = 1e11;

function historyTimestampMs(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < SECONDS_THRESHOLD ? Math.round(n * 1000) : Math.round(n);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  // protojson pode serializar int64 como { low, high }? Não: uint64 vira número ou string.
  return null;
}

function isIgnoredHistoryJid(jid: string): boolean {
  const lower = jid.toLowerCase();
  return !lower.includes("@") || lower.endsWith("@broadcast") || lower.endsWith("@newsletter");
}

function isPeerHistoryItem(...records: Array<Record<string, unknown> | null>): boolean {
  return records.some((rec) => {
    if (!rec) return false;
    return str(pickLoose(rec, "category")).trim().toLowerCase() === "peer";
  });
}

/**
 * Lê um evento HistorySync do webhook do WuzAPI de forma defensiva.
 * O WuzAPI serializa o evento do whatsmeow com encoding/json e as tags proto
 * (camelCase; "ID", "Data" e "URL" com maiúsculas), mas aceitamos variações de caixa.
 * Não copia miniaturas nem blobs de mídia; descarta status, protocolo, reações,
 * mensagens sem conteúdo e mensagens sem timestamp válido.
 */
export function parseHistorySyncEvent(event: Record<string, unknown>, nowMs = Date.now()): ParsedHistorySync {
  const data = recordLoose(event, "Data") ?? event;
  const syncTypeRaw = pickLoose(data, "syncType");
  const syncType = syncTypeRaw == null ? null : String(syncTypeRaw);
  const conversations = pickLoose(data, "conversations");
  const out: ParsedHistoryMessage[] = [];
  const parsedConversations: ParsedHistoryConversation[] = [];
  const lidToPhone = new Map<string, string>();
  const pushNames = new Map<string, string>();
  if (!Array.isArray(conversations)) return { syncType, messages: out, conversations: parsedConversations, lidToPhone, pushNames };
  // Lotes só de status (INITIAL_STATUS_V3 = 1) não trazem conversas úteis.
  if (syncType && (/STATUS/i.test(syncType) || syncType === "1")) {
    return { syncType, messages: out, conversations: parsedConversations, lidToPhone, pushNames };
  }

  const phoneToLid = new Map<string, string>();
  const mappings = pickLoose(data, "phoneNumberToLidMappings");
  if (Array.isArray(mappings)) {
    for (const raw of mappings) {
      const rec = asRecord(raw);
      const pn = normalizeChatJid(str(pickLoose(rec, "pnJID", "pnJid")));
      const lid = normalizeChatJid(str(pickLoose(rec, "lidJID", "lidJid")));
      if (pn.endsWith("@s.whatsapp.net") && isLidJid(lid)) {
        lidToPhone.set(lid, pn);
        phoneToLid.set(pn, lid);
      }
    }
  }

  const pushnameList = pickLoose(data, "pushnames");
  if (Array.isArray(pushnameList)) {
    for (const item of pushnameList) {
      const rec = asRecord(item);
      const jid = normalizeChatJid(str(pickLoose(rec, "ID", "id")));
      const name = str(pickLoose(rec, "pushname")).trim();
      if (jid && name) pushNames.set(jid, name);
    }
  }

  for (const rawConversation of conversations) {
    try {
      const conversation = asRecord(rawConversation);
      if (!conversation) continue;
      const rawId = normalizeChatJid(str(pickLoose(conversation, "ID", "id")));
      if (!rawId || isIgnoredHistoryJid(rawId)) continue;
      const isGroup = isGroupJid(rawId);
      const pnJid = normalizeChatJid(str(pickLoose(conversation, "pnJID", "pnJid")));
      const lidJid = normalizeChatJid(str(pickLoose(conversation, "lidJID", "lidJid")));
      // Em conversas 1:1 endereçadas por @lid, preferimos o telefone real (pnJID), como no ao vivo.
      let chatJid = rawId;
      const mappedPhone = lidToPhone.get(rawId);
      if (!isGroup && isLidJid(rawId)) {
        if (pnJid.endsWith("@s.whatsapp.net")) chatJid = pnJid;
        else if (mappedPhone) chatJid = mappedPhone;
      }
      const altLid = lidJid || phoneToLid.get(chatJid) || (isLidJid(rawId) ? rawId : "");
      const altChatJid = !isGroup && altLid && altLid !== chatJid ? altLid : null;
      const aliases = new Set([rawId, chatJid, pnJid, lidJid, altLid, mappedPhone ?? ""].filter(Boolean));

      const conversationName =
        str(pickLoose(conversation, "name")).trim() || str(pickLoose(conversation, "displayName")).trim() || null;
      const pushnameForChat = pushNames.get(chatJid) ?? pushNames.get(rawId) ?? null;
      const activityCandidates = [
        pickLoose(conversation, "conversationTimestamp"),
        pickLoose(conversation, "lastMsgTimestamp"),
      ]
        .map(historyTimestampMs)
        .filter((value): value is number => value != null && value <= nowMs + MAX_FUTURE_SKEW_MS);
      const lastActivityMs = activityCandidates.length > 0
        ? Math.min(Math.max(...activityCandidates), nowMs)
        : null;
      const messagesBefore = out.length;

      const items = pickLoose(conversation, "messages");
      for (const rawItem of Array.isArray(items) ? items : []) {
        try {
          const item = asRecord(rawItem);
          if (!item) continue;
          const web = recordLoose(item, "message") ?? item;
          // Mensagens apagadas/revogadas (stub REVOKE = 1) não entram, mesmo que ainda tragam conteúdo.
          const stub = pickLoose(web, "messageStubType");
          if (stub != null && (Number(stub) === 1 || String(stub).toUpperCase() === "REVOKE")) continue;
          const key = recordLoose(web, "key");
          if (!key) continue;
          const waId = str(pickLoose(key, "ID", "id"));
          if (!waId) continue;
          if (isPeerHistoryItem(web, item, key)) continue;
          const remoteJid = normalizeChatJid(str(pickLoose(key, "remoteJID", "remoteJid")));
          if (remoteJid && (isIgnoredHistoryJid(remoteJid) || !aliases.has(remoteJid))) continue;

          const sentAtMs = historyTimestampMs(pickLoose(web, "messageTimestamp"));
          if (sentAtMs == null) continue;
          if (sentAtMs > nowMs + MAX_FUTURE_SKEW_MS) continue;

          const rawContent = recordLoose(web, "message");
          if (!rawContent) continue;
          const editTargetId =
            pickStringDeep(web, ["editTargetID"]) ||
            pickStringDeep(item, ["editTargetID"]) ||
            null;
          const interpreted = interpretRawMessage(rawContent, {
            allowRevoke: true,
            editTargetId,
          });
          if (!interpreted) continue;

          const fromMe = Boolean(pickLoose(key, "fromMe"));
          const participant = normalizeChatJid(
            str(pickLoose(key, "participant")) || str(pickLoose(web, "participant")),
          );
          // Em grupos recebidos, o remetente é o participante; nos demais casos, a própria conversa.
          // Em grupos enviados por mim, o participante da chave é o meu próprio JID (usado ao citar a mensagem).
          const senderJid = isGroup && participant ? participant : chatJid;
          const pushName = str(pickLoose(web, "pushName")).trim() || null;
          const senderName = fromMe ? pushName : pushName ?? (isGroup ? null : pushnameForChat);
          const participantAltRaw =
            pickLoose(key, "participantAlt", "participantPN", "participantPn") ??
            pickLoose(web, "participantAlt", "participantPN", "participantPn");
          const participantAlt = participantAltRaw != null ? normalizeChatJid(str(participantAltRaw)) : "";
          const senderAltJid = chooseSenderAlt(senderJid, [participantAlt]);

          const groupMentioned =
            unwrapMessage(rawContent).groupMentioned ||
            Boolean(pickLoose(web, "IsGroupMentioned", "isGroupMentioned")) ||
            Boolean(pickLoose(item, "IsGroupMentioned", "isGroupMentioned"));
          const base = {
            waId,
            chatJid,
            senderJid,
            senderAltJid,
            senderName,
            fromMe,
            isGroup,
            sentAt: new Date(Math.min(sentAtMs, nowMs)),
            chatName: conversationName ?? (isGroup || fromMe ? null : pushnameForChat),
            altChatJid,
            ...(groupMentioned ? { groupMentioned: true } : {}),
          };
          if (interpreted.type === "revoke") {
            // Ação de revogação: o Store marca a original no cache, sem gravar este evento como mensagem.
            out.push({
              ...base,
              kind: "other",
              text: "[mensagem apagada]",
              media: null,
              readable: true,
              unsupported: false,
              revokeTargetId: interpreted.targetId,
            });
          } else {
            const mentionFields = mentionExtraFields(extractMentionContext(rawContent), interpreted.text);
            if (interpreted.type === "edit") {
              out.push({
                ...base,
                ...contentFields(interpreted),
                ...mentionFields,
                editTargetId: interpreted.targetId,
                edited: true,
              });
            } else {
              out.push({
                ...base,
                ...contentFields(interpreted),
                ...mentionFields,
                ...(interpreted.edited ? { edited: true } : {}),
              });
            }
          }
        } catch {
          // Uma mensagem malformada não derruba o lote.
        }
      }
      // Conversas sem mensagens só entram na lista quando trazem metadado de atividade.
      if (lastActivityMs != null || out.length > messagesBefore) {
        parsedConversations.push({ chatJid, altChatJid, isGroup, name: conversationName, lastActivityMs });
      }
    } catch {
      // Uma conversa malformada não derruba o lote.
    }
  }
  return { syncType, messages: out, conversations: parsedConversations, lidToPhone, pushNames };
}
