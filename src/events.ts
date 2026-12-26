import { isBroadcastJid, isGroupJid, isLidJid, normalizeChatJid } from "./phone.js";
import type { MediaDescriptor } from "./wuzapi.js";

export interface ParsedMessage {
  waId: string;
  chatJid: string;
  senderJid: string;
  senderName: string | null;
  fromMe: boolean;
  isGroup: boolean;
  kind: "text" | "audio" | "image" | "video" | "document" | "other";
  text: string;
  sentAt: Date;
  media: MediaDescriptor | null;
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
  const event = asRecord(payload.event) ?? asRecord(payload.data) ?? payload;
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

function mediaFrom(message: Record<string, unknown>, key: string): MediaDescriptor | null {
  const media = asRecord(message[key]);
  if (!media) return null;
  return {
    url: str(pick(media, "url", "URL", "Url")) || undefined,
    directPath: str(pick(media, "directPath", "DirectPath")) || undefined,
    mimetype: str(pick(media, "mimetype", "Mimetype", "mimeType")) || undefined,
    fileSha256: str(pick(media, "fileSha256", "fileSHA256", "FileSHA256")) || undefined,
    fileEncSha256: str(pick(media, "fileEncSha256", "fileEncSHA256", "FileEncSHA256")) || undefined,
    fileLength: Number(pick(media, "fileLength", "FileLength") ?? 0) || undefined,
    mediaKey: str(pick(media, "mediaKey", "MediaKey")) || undefined,
  };
}

export function parseMessageEvent(event: Record<string, unknown>): ParsedMessage | null {
  const info = asRecord(event.Info) ?? asRecord(event.info);
  const message = asRecord(event.Message) ?? asRecord(event.message);
  if (!info || !message) return null;

  const rawChatJid = normalizeChatJid(str(pick(info, "Chat", "chat")));
  const waId = str(pick(info, "ID", "Id", "id"));
  if (!rawChatJid || !waId) return null;
  // Status e listas de transmissão chegam com IsGroup=true; não são grupos e não viram conversa.
  if (isBroadcastJid(rawChatJid)) return null;

  const timestampRaw = pick(info, "Timestamp", "timestamp");
  const sentAt = timestampRaw ? new Date(String(timestampRaw)) : new Date();
  const isGroup = Boolean(pick(info, "IsGroup", "isGroup")) || isGroupJid(rawChatJid);
  const fromMe = Boolean(pick(info, "IsFromMe", "isFromMe"));
  const senderAlt = normalizeChatJid(str(pick(info, "SenderAlt", "senderAlt")));
  const recipientAlt = normalizeChatJid(str(pick(info, "RecipientAlt", "recipientAlt")));
  const chatAlt = normalizeChatJid(str(pick(info, "ChatAlt", "chatAlt")));
  const senderPn = normalizeChatJid(str(pick(info, "SenderPN", "senderPN")));
  const recipientPn = normalizeChatJid(str(pick(info, "RecipientPN", "recipientPN")));
  // Em conversas 1:1, o WhatsApp envia frequentemente @lid em Chat e o número
  // real (@s.whatsapp.net) em ChatAlt/SenderAlt/RecipientAlt ou *PN. Só
  // aceitamos candidatos do lado do CONTATO: Sender* em fromMe é o telefone do
  // próprio dono e Recipient* em fromMe=false também.
  let chatJid = rawChatJid;
  if (!isGroup && isLidJid(rawChatJid)) {
    const candidates = fromMe
      ? [chatAlt, recipientAlt, recipientPn]
      : [chatAlt, senderAlt, senderPn];
    const phoneJid = candidates.find((candidate) => candidate.endsWith("@s.whatsapp.net"));
    if (phoneJid) chatJid = phoneJid;
  }
  const senderJid = normalizeChatJid(str(pick(info, "Sender", "sender", "SenderAlt"))) || chatJid;
  const senderName = str(pick(info, "PushName", "pushName")) || null;

  const conversation = str(pick(message, "conversation"));
  const extended = asRecord(message.extendedTextMessage);
  const image = asRecord(message.imageMessage);
  const video = asRecord(message.videoMessage);
  const document = asRecord(message.documentMessage);
  const audio = asRecord(message.audioMessage);

  let kind: ParsedMessage["kind"] = "other";
  let text: string;
  let media: MediaDescriptor | null = null;

  if (conversation) {
    kind = "text";
    text = conversation;
  } else if (extended?.text) {
    kind = "text";
    text = str(extended.text);
  } else if (audio) {
    kind = "audio";
    text = audio.ptt ? "[áudio]" : "[áudio]";
    media = mediaFrom(message, "audioMessage");
  } else if (image) {
    kind = "image";
    text = str(image.caption) || "[imagem]";
  } else if (video) {
    kind = "video";
    text = str(video.caption) || "[vídeo]";
  } else if (document) {
    kind = "document";
    text = str(document.fileName ?? document.title) || "[documento]";
  } else {
    text = "[mensagem]";
  }

  return {
    waId,
    chatJid,
    senderJid,
    senderName,
    fromMe,
    isGroup,
    kind,
    text,
    sentAt: Number.isNaN(sentAt.getTime()) ? new Date() : sentAt,
    media,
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

export interface ParsedHistorySync {
  /** Tipo do lote (ex.: RECENT, FULL, INITIAL_BOOTSTRAP), quando informado. */
  syncType: string | null;
  messages: ParsedHistoryMessage[];
  /** Mapeamentos @lid -> telefone informados no lote (normalizados). */
  lidToPhone: Map<string, string>;
}

const HISTORY_WRAPPER_KEYS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
] as const;

const HISTORY_IGNORED_CONTENT_KEYS = [
  "protocolMessage",
  "reactionMessage",
  "encReactionMessage",
  "senderKeyDistributionMessage",
  "pollUpdateMessage",
  "keepInChatMessage",
  "pinInChatMessage",
] as const;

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

/** Desembrulha mensagens efêmeras/visualização única/documento com legenda/enviadas por outro aparelho. */
function unwrapHistoryContent(message: Record<string, unknown>): Record<string, unknown> {
  let current = message;
  for (let depth = 0; depth < 5; depth += 1) {
    let inner: Record<string, unknown> | null = null;
    for (const key of [...HISTORY_WRAPPER_KEYS, "deviceSentMessage"]) {
      const wrapper = recordLoose(current, key);
      if (wrapper) {
        inner = recordLoose(wrapper, "message");
        if (inner) break;
      }
    }
    if (!inner) break;
    current = inner;
  }
  return current;
}

function historyContent(
  message: Record<string, unknown>,
): { kind: ParsedMessage["kind"]; text: string; media: MediaDescriptor | null } | null {
  const conversation = str(pickLoose(message, "conversation"));
  const extended = recordLoose(message, "extendedTextMessage");
  const image = recordLoose(message, "imageMessage");
  const video = recordLoose(message, "videoMessage");
  const document = recordLoose(message, "documentMessage");
  const audio = recordLoose(message, "audioMessage");

  if (conversation) return { kind: "text", text: conversation, media: null };
  if (extended && str(pickLoose(extended, "text"))) {
    return { kind: "text", text: str(pickLoose(extended, "text")), media: null };
  }
  if (audio) return { kind: "audio", text: "[áudio]", media: mediaFrom(message, audioKey(message)) };
  if (image) return { kind: "image", text: str(pickLoose(image, "caption")) || "[imagem]", media: null };
  if (video) return { kind: "video", text: str(pickLoose(video, "caption")) || "[vídeo]", media: null };
  if (document) {
    return {
      kind: "document",
      text: str(pickLoose(document, "caption")) || str(pickLoose(document, "fileName", "title")) || "[documento]",
      media: null,
    };
  }
  if (HISTORY_IGNORED_CONTENT_KEYS.some((key) => recordLoose(message, key))) return null;
  // Outros tipos com conteúdo (figurinha, contato, localização...) seguem a mesma regra do ao vivo.
  const hasContent = Object.keys(message).some((key) => key !== "messageContextInfo" && key !== "MessageContextInfo");
  if (!hasContent) return null;
  return { kind: "other", text: "[mensagem]", media: null };
}

function audioKey(message: Record<string, unknown>): string {
  return ["audioMessage", "AudioMessage", "AUDIOMESSAGE", "audiomessage"].find((key) => message[key]) ?? "audioMessage";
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
  const lidToPhone = new Map<string, string>();
  if (!Array.isArray(conversations)) return { syncType, messages: out, lidToPhone };
  // Lotes só de status (INITIAL_STATUS_V3 = 1) não trazem conversas úteis.
  if (syncType && (/STATUS/i.test(syncType) || syncType === "1")) return { syncType, messages: out, lidToPhone };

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

  const pushnames = new Map<string, string>();
  const pushnameList = pickLoose(data, "pushnames");
  if (Array.isArray(pushnameList)) {
    for (const item of pushnameList) {
      const rec = asRecord(item);
      const jid = normalizeChatJid(str(pickLoose(rec, "ID", "id")));
      const name = str(pickLoose(rec, "pushname")).trim();
      if (jid && name) pushnames.set(jid, name);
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
      const pushnameForChat = pushnames.get(chatJid) ?? pushnames.get(rawId) ?? null;

      const items = pickLoose(conversation, "messages");
      if (!Array.isArray(items)) continue;
      for (const rawItem of items) {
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
          const remoteJid = normalizeChatJid(str(pickLoose(key, "remoteJID", "remoteJid")));
          if (remoteJid && (isIgnoredHistoryJid(remoteJid) || !aliases.has(remoteJid))) continue;

          const sentAtMs = historyTimestampMs(pickLoose(web, "messageTimestamp"));
          if (sentAtMs == null) continue;
          if (sentAtMs > nowMs + MAX_FUTURE_SKEW_MS) continue;

          const rawContent = recordLoose(web, "message");
          if (!rawContent) continue;
          const content = historyContent(unwrapHistoryContent(rawContent));
          if (!content) continue;

          const fromMe = Boolean(pickLoose(key, "fromMe"));
          const participant = normalizeChatJid(
            str(pickLoose(key, "participant")) || str(pickLoose(web, "participant")),
          );
          // Em grupos recebidos, o remetente é o participante; nos demais casos, a própria conversa.
          // Em grupos enviados por mim, o participante da chave é o meu próprio JID (usado ao citar a mensagem).
          const senderJid = isGroup && participant ? participant : chatJid;
          const pushName = str(pickLoose(web, "pushName")).trim() || null;
          const senderName = fromMe ? pushName : pushName ?? (isGroup ? null : pushnameForChat);

          out.push({
            waId,
            chatJid,
            senderJid,
            senderName,
            fromMe,
            isGroup,
            kind: content.kind,
            text: content.text,
            sentAt: new Date(Math.min(sentAtMs, nowMs)),
            media: content.media,
            chatName: conversationName ?? (isGroup || fromMe ? null : pushnameForChat),
            altChatJid,
          });
        } catch {
          // Uma mensagem malformada não derruba o lote.
        }
      }
    } catch {
      // Uma conversa malformada não derruba o lote.
    }
  }
  return { syncType, messages: out, lidToPhone };
}
