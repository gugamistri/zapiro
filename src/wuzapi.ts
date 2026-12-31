import { normalizeChatJid } from "./phone.js";

export interface WuzapiClient {
  /** Valida apenas conectividade do WuzAPI, sem exigir admin nem expor dados. */
  healthCheck(timeoutMs?: number): Promise<void>;
  createUser(input: { name: string; token: string; webhook: string; events: string; hmacKey?: string }): Promise<{ id: string }>;
  deleteUserFull(id: string): Promise<void>;
  setWebhook(token: string, webhookUrl: string): Promise<void>;
  /** Define a chave HMAC por usuário usada pelo WuzAPI para assinar os webhooks. */
  setWebhookHmac(token: string, hmacKey: string): Promise<void>;
  getWebhookSecurity(token: string): Promise<{ webhook: string; hmacConfigured: boolean }>;
  /** Desliga a gravação de histórico de mensagens do usuário no WuzAPI (history=0). */
  disableHistory(token: string): Promise<void>;
  /**
   * Garante que a conta assina o evento HistorySync sem derrubar a sessão conectada.
   * Lê o webhook atual (GET /webhook) e, se faltar HistorySync, regrava a mesma URL com a lista
   * de eventos ampliada (PUT /webhook). Retorna true se atualizou.
   */
  ensureHistorySyncSubscription(token: string): Promise<boolean>;
  connect(token: string): Promise<void>;
  disconnect(token: string): Promise<void>;
  logout(token: string): Promise<void>;
  status(token: string): Promise<{ connected: boolean; loggedIn: boolean; jid?: string | null }>;
  qr(token: string): Promise<string | null>;
  pairPhone(token: string, phone: string): Promise<string>;
  conversations(token: string, limit: number): Promise<WuzConversation[]>;
  /** Grupos dos quais a conta participa, com o assunto (nome) de cada grupo. */
  listGroups(token: string): Promise<WuzGroup[]>;
  /**
   * Dados de um grupo (GET /group/info?groupJID=...): assunto e participantes.
   * Usado para nomear grupos que ficaram sem nome depois de /group/list (ex.: quando
   * /group/list falha por rate limit, ou grupo sem assunto). Retorna null em falha.
   */
  getGroupInfo(token: string, groupJid: string): Promise<WuzGroupInfo | null>;
  /** Contatos sincronizados no WuzAPI (/user/contacts) para resolver nomes de conversas 1:1. */
  listContacts(token: string): Promise<WuzContact[]>;
  /** Resolve o @lid de um telefone (GET /user/lid/<phone>), usado para nomear o próprio chat. */
  getLidForPhone(token: string, phone: string): Promise<string | null>;
  sendText(token: string, input: { phone: string; body: string; replyTo?: { stanzaId: string; participant: string } }): Promise<{ id: string }>;
  /** Envia imagem (data URL data:image/...) pelo WuzAPI 1.1.2 (POST /chat/send/image). */
  sendImage(token: string, input: { phone: string; image: string; caption?: string }): Promise<{ id: string }>;
  /** Envia documento (data URL) pelo WuzAPI 1.1.2 (POST /chat/send/document). */
  sendDocument(token: string, input: { phone: string; document: string; fileName: string; mimeType: string; caption?: string }): Promise<{ id: string }>;
  downloadMedia(token: string, kind: MediaKind, media: MediaDescriptor): Promise<Buffer>;
  downloadAudio(token: string, media: MediaDescriptor): Promise<Buffer>;
  /**
   * Pede ao celular o histórico anterior a uma mensagem-âncora de uma conversa
   * (GET /session/history do WuzAPI 1.1.2, HISTORY_SYNC_ON_DEMAND). O resultado
   * chega depois pelo webhook HistorySync. Os 5 parâmetros vão sempre explícitos
   * para o WuzAPI nunca usar o lastMessageCache da conta (que pode ser de outra conversa).
   */
  requestHistorySync(token: string, input: HistorySyncRequest): Promise<void>;
  /**
   * Pede ao celular uma cópia de uma mensagem que não está disponível (POST
   * /chat/request-unavailable-message do WuzAPI 1.1.2). Retorna o request_id
   * usado para correlacionar a resposta que chega depois pelo webhook Message.
   */
  requestUnavailableMessage(token: string, input: UnavailableMessageRequest): Promise<string | null>;
}

export interface UnavailableMessageRequest {
  chat: string;
  sender: string;
  id: string;
}

export interface HistorySyncRequest {
  chatJid: string;
  /** 1..1000 */
  count: number;
  oldestMsgId: string;
  oldestMsgFromMe: boolean;
  /** Horário da âncora em milissegundos. */
  oldestMsgTimestampMs: number;
}

export interface WuzConversation {
  chatJid: string;
  name?: string;
  preview?: string;
  timestamp?: string;
}

export interface WuzGroup {
  jid: string;
  name: string;
}

export interface WuzGroupParticipant {
  /** Telefone do participante (@s.whatsapp.net), quando informado. */
  phoneJid: string | null;
  /** LID do participante (@lid), quando informado. */
  lidJid?: string | null;
  /** Nome exibido informado pelo WhatsApp, quando houver. */
  displayName: string | null;
}

export interface WuzGroupInfo {
  jid: string;
  name: string;
  participants: WuzGroupParticipant[];
}

export interface WuzContact {
  jid: string;
  name: string;
  /** Origem do nome na agenda: nome completo/primeiro/empresa vs. apenas PushName. */
  source?: "agenda" | "push";
}

function jidString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const user = rec.User ?? rec.user;
    const server = rec.Server ?? rec.server;
    if (typeof user === "string" && typeof server === "string") return `${user}@${server}`;
  }
  return "";
}

function normalizeLid(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = normalizeChatJid(trimmed);
  const lower = normalized.toLowerCase();
  if (lower.endsWith("@lid")) return `${normalized.slice(0, -4)}@lid`;
  // Alguns builds devolvem apenas o identificador numérico; nesse caso o @lid é implícito.
  if (!normalized.includes("@")) return `${normalized}@lid`;
  return null;
}

/** Extrai o @lid de uma resposta de GET /user/lid/<telefone> (LID/lid/JID/jid). */
export function parseLidResponse(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    if (typeof data === "string") return normalizeLid(data);
    if (typeof data === "number") return normalizeLid(String(data));
    return null;
  }
  const rec = data as Record<string, unknown>;
  const raw = rec.LID ?? rec.lid ?? rec.JID ?? rec.jid;
  if (typeof raw === "string") return normalizeLid(raw);
  const jid = jidString(raw);
  return jid ? normalizeLid(jid) : null;
}

/**
 * Extrai JID e nome dos grupos de uma resposta de GET /group/list do WuzAPI 1.1.2:
 * { Groups: [ { JID: "1203...@g.us", Name: "Assunto", Topic: "..." } ] }.
 * Aceita variações de caixa (groups/jid/name/subject) por segurança.
 */
export function parseGroupList(data: unknown): WuzGroup[] {
  let list: unknown = data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    list = rec.Groups ?? rec.groups ?? [];
  }
  if (!Array.isArray(list)) return [];
  const groups: WuzGroup[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const jid = jidString(rec.JID ?? rec.jid ?? rec.Jid ?? rec.id);
    if (!jid.endsWith("@g.us")) continue;
    const rawName = rec.Name ?? rec.name ?? rec.Subject ?? rec.subject;
    const name = typeof rawName === "string" ? rawName.trim() : "";
    groups.push({ jid, name });
  }
  return groups;
}

/** Lê GET /group/info: { JID, Name, Participants: [{ JID, PhoneNumber, DisplayName }] }. */
export function parseGroupInfo(data: unknown): WuzGroupInfo | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rec = data as Record<string, unknown>;
  const inner = rec.JID ?? rec.jid ?? rec.Jid;
  const source = inner === undefined && rec.data && typeof rec.data === "object"
    ? (rec.data as Record<string, unknown>)
    : rec;
  const jid = jidString(source.JID ?? source.jid ?? source.Jid);
  const rawName = source.Name ?? source.name ?? source.Subject ?? source.subject;
  const name = typeof rawName === "string" ? rawName.trim() : "";
  const rawParticipants = source.Participants ?? source.participants;
  const participants: WuzGroupParticipant[] = [];
  if (Array.isArray(rawParticipants)) {
    for (const item of rawParticipants) {
      if (!item || typeof item !== "object") continue;
      const p = item as Record<string, unknown>;
      const phone = jidString(p.PhoneNumber ?? p.phoneNumber ?? p.PN ?? p.pn);
      const jidP = jidString(p.JID ?? p.jid ?? p.Jid);
      const rawLid = jidString(p.LID ?? p.lid ?? p.Lid);
      const normalizedPhone = phone ? normalizeChatJid(phone) : "";
      const normalizedJid = jidP ? normalizeChatJid(jidP) : "";
      const phoneJid = normalizedPhone.endsWith("@s.whatsapp.net")
        ? normalizedPhone
        : normalizedJid.endsWith("@s.whatsapp.net")
          ? normalizedJid
          : null;
      const lidJid =
        normalizeLid(rawLid) ??
        (normalizedJid.endsWith("@lid") ? normalizedJid : null) ??
        (normalizedPhone.endsWith("@lid") ? normalizedPhone : null);
      const rawDisplay = p.DisplayName ?? p.displayName ?? p.display_name;
      const displayName = typeof rawDisplay === "string" && rawDisplay.trim() ? rawDisplay.trim() : null;
      participants.push({ phoneJid, lidJid, displayName });
    }
  }
  return { jid, name, participants };
}

/**
 * Extrai JID e nome dos contatos de uma resposta de GET /user/contacts do WuzAPI:
 * { "<jid>": { Found, FirstName, FullName, PushName, BusinessName } }.
 */
export function parseContactListDetailed(data: unknown): WuzContact[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const rec = data as Record<string, unknown>;
  const map = (rec.contacts && typeof rec.contacts === "object" && !Array.isArray(rec.contacts))
    ? (rec.contacts as Record<string, unknown>)
    : rec;
  const contacts: WuzContact[] = [];
  for (const [rawJid, value] of Object.entries(map)) {
    const jid = rawJid.trim();
    if (!jid.includes("@") || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) continue;
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    const agendaCandidates = [item.FullName, item.fullName, item.FirstName, item.firstName, item.BusinessName, item.businessName];
    const pushCandidates = [item.PushName, item.pushName];
    let name = "";
    let source: "agenda" | "push" = "agenda";
    for (const candidate of agendaCandidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        name = candidate.trim();
        break;
      }
    }
    if (!name) {
      for (const candidate of pushCandidates) {
        if (typeof candidate === "string" && candidate.trim()) {
          name = candidate.trim();
          source = "push";
          break;
        }
      }
    }
    if (!name) continue;
    contacts.push({ jid, name, source });
  }
  return contacts;
}

/** Mantém o contrato { jid, name } usado pela importação e pelos testes existentes. */
export function parseContactList(data: unknown): WuzContact[] {
  return parseContactListDetailed(data).map(({ jid, name }) => ({ jid, name }));
}

export interface MediaDescriptor {
  url?: string;
  directPath?: string;
  mimetype?: string;
  fileSha256?: string;
  fileEncSha256?: string;
  fileLength?: number;
  mediaKey?: string;
  /** Duração em segundos (áudio/vídeo/ptv), quando o proto traz `seconds`. */
  seconds?: number;
  /** documentMessage.fileName ou title. */
  fileName?: string;
  pageCount?: number;
  width?: number;
  height?: number;
}

export type MediaKind = "image" | "video" | "audio" | "document" | "sticker";

/** true só com localizador e chave. Sem isso o WuzAPI 1.1.2 responde 500 "MediaKey is required" / "no URL". */
export function isDownloadableMedia(media: MediaDescriptor | null | undefined): boolean {
  if (!media) return false;
  return Boolean(media.url || media.directPath) && Boolean(media.mediaKey);
}

const DOWNLOAD_PATHS: Record<MediaKind, string> = {
  image: "/chat/downloadimage",
  video: "/chat/downloadvideo",
  audio: "/chat/downloadaudio",
  document: "/chat/downloaddocument",
  sticker: "/chat/downloadsticker",
};

export const MEDIA_DOWNLOAD_LIMITS: Record<MediaKind, number> = {
  image: 20 * 1024 * 1024,
  sticker: 20 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
};

export const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;

/** Limite duro de download por tipo, independente do fileLength declarado. */
export class MediaDownloadLimitError extends Error {
  constructor(
    readonly kind: MediaKind,
    readonly limitBytes: number,
  ) {
    super("A mídia passa do limite de download");
    this.name = "MediaDownloadLimitError";
  }
}

class ResponseTooLargeError extends Error {
  constructor() {
    super("Resposta do download passou do limite");
    this.name = "ResponseTooLargeError";
  }
}

export function decodeDownloadPayload(data: unknown): Buffer {
  let payload = data;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.startsWith("{")) {
      try {
        payload = JSON.parse(trimmed) as unknown;
      } catch {
        // Segue como base64.
      }
    }
  }
  const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const encoded = rec ? String(rec.Data ?? rec.data ?? "") : String(payload ?? "");
  const base64 = encoded.includes(",") ? encoded.slice(encoded.indexOf(",") + 1) : encoded;
  const clean = base64.replace(/\s+/g, "");
  if (!clean) throw new Error("WuzAPI devolveu mídia vazia");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new Error("WuzAPI devolveu mídia inválida");
  }
  const bytes = Buffer.from(clean, "base64");
  if (bytes.length === 0) throw new Error("WuzAPI devolveu mídia vazia");
  if (bytes.toString("base64") !== clean) {
    bytes.fill(0);
    throw new Error("WuzAPI devolveu mídia inválida");
  }
  return bytes;
}

interface WuzResponse<T> {
  success?: boolean;
  data?: T;
  error?: string;
}

/** Erro devolvido pelo WuzAPI, com o status HTTP e o caminho da chamada. */
export class WuzapiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly path: string,
  ) {
    super(message);
    this.name = "WuzapiError";
  }
}

async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError();
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ResponseTooLargeError();
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      for (const chunk of chunks) chunk.fill(0);
      throw new ResponseTooLargeError();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function createWuzapiClient(baseUrl: string, adminToken: string, fetchImpl: typeof fetch = fetch): WuzapiClient {
  async function call<T>(
    path: string,
    init: RequestInit,
    token?: string,
    admin = false,
    opts: { timeoutMs?: number; maxResponseBytes?: number } = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Content-Type", "application/json");
    if (admin) headers.set("Authorization", adminToken);
    if (token) headers.set("token", token);
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers,
      ...(opts.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
    });
    const text = opts.maxResponseBytes !== undefined
      ? await readTextLimited(response, opts.maxResponseBytes)
      : await response.text();
    let json: WuzResponse<T> | T | null;
    try {
      json = text ? (JSON.parse(text) as WuzResponse<T> | T) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const err = json && typeof json === "object" && "error" in json ? String((json as WuzResponse<T>).error) : text;
      throw new WuzapiError(`WuzAPI ${path} falhou: ${response.status} ${err}`, response.status, path);
    }
    if (json && typeof json === "object" && "data" in (json as object)) {
      return ((json as WuzResponse<T>).data ?? json) as T;
    }
    return json as T;
  }

  return {
    async healthCheck(timeoutMs) {
      // /health é público e barato: só interessa o status, sem corpo/usuários/segredos.
      const path = "/health";
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs ?? 3000),
      });
      if (!response.ok) {
        throw new WuzapiError(`WuzAPI ${path} falhou: ${response.status}`, response.status, path);
      }
    },
    async createUser(input) {
      const data = await call<{ id?: string | number }>(
        "/admin/users",
        {
          method: "POST",
          body: JSON.stringify({
            name: input.name,
            token: input.token,
            webhook: input.webhook,
            events: input.events,
            ...(input.hmacKey ? { hmacKey: input.hmacKey } : {}),
            // history=0 desliga message_history; days_to_sync_history fica no padrão (0).
            history: 0,
          }),
        },
        undefined,
        true,
      );
      return { id: String(data.id ?? "") };
    },
    async deleteUserFull(id) {
      await call(`/admin/users/${encodeURIComponent(id)}/full`, { method: "DELETE" }, undefined, true);
    },
    async setWebhook(token, webhookUrl) {
      await call("/webhook", { method: "POST", body: JSON.stringify({ webhookurl: webhookUrl, webhookURL: webhookUrl }) }, token, false, { timeoutMs: 10_000 });
    },
    async setWebhookHmac(token, hmacKey) {
      await call("/session/hmac/config", { method: "POST", body: JSON.stringify({ hmac_key: hmacKey }) }, token, false, { timeoutMs: 10_000 });
    },
    async getWebhookSecurity(token) {
      const current = await call<{ webhook?: string }>("/webhook", { method: "GET" }, token, false, { timeoutMs: 10_000 });
      const hmac = await call<{ hmac_key?: string }>("/session/hmac/config", { method: "GET" }, token, false, { timeoutMs: 10_000 });
      return {
        webhook: typeof current?.webhook === "string" ? current.webhook : "",
        hmacConfigured: typeof hmac?.hmac_key === "string" && hmac.hmac_key.length > 0,
      };
    },
    async disableHistory(token) {
      try {
        await call("/session/history", { method: "POST", body: JSON.stringify({ history: 0 }) }, token);
      } catch {
        // best-effort: contas antigas são reprocessadas na próxima reconexão
      }
    },
    async ensureHistorySyncSubscription(token) {
      try {
        const current = await call<{ webhook?: string; subscribe?: unknown }>("/webhook", { method: "GET" }, token);
        const webhook = typeof current?.webhook === "string" ? current.webhook : "";
        const events = Array.isArray(current?.subscribe)
          ? current.subscribe.map((e) => String(e).trim()).filter(Boolean)
          : [];
        // Sem webhook configurado não há o que preservar; o pareamento configura depois.
        if (!webhook || events.includes("All") || events.includes("HistorySync")) return false;
        await call(
          "/webhook",
          { method: "PUT", body: JSON.stringify({ webhook, events: [...events, "HistorySync"], active: true }) },
          token,
        );
        return true;
      } catch {
        // best-effort: tenta de novo no próximo processo
        return false;
      }
    },
    async connect(token) {
      try {
        await call(
          "/session/connect",
          {
            method: "POST",
            body: JSON.stringify({
              // HistorySync: o histórico recente do pareamento chega pelo webhook e fica só no cache efêmero.
              Subscribe: ["Message", "Connected", "Disconnected", "LoggedOut", "PushName", "HistorySync"],
              Immediate: true,
            }),
          },
          token,
        );
      } catch (error) {
        // 409 = sessão já conectada ou em inicialização: conectar de novo é idempotente.
        if (error instanceof WuzapiError && error.status === 409) return;
        throw error;
      }
    },
    async requestHistorySync(token, input) {
      const count = Math.min(1000, Math.max(1, Math.trunc(input.count) || 50));
      const params = new URLSearchParams({
        chat_jid: input.chatJid,
        count: String(count),
        oldest_msg_id: input.oldestMsgId,
        oldest_msg_from_me: input.oldestMsgFromMe ? "true" : "false",
        oldest_msg_timestamp: String(Math.trunc(input.oldestMsgTimestampMs)),
      });
      await call(`/session/history?${params.toString()}`, { method: "GET" }, token);
    },
    async requestUnavailableMessage(token, input) {
      const data = await call<{
        request_id?: unknown;
        requestId?: unknown;
        RequestID?: unknown;
        RequestId?: unknown;
      } | string>(
        "/chat/request-unavailable-message",
        {
          method: "POST",
          body: JSON.stringify({ chat: input.chat, sender: input.sender, id: input.id }),
        },
        token,
      );
      if (typeof data === "string") return data.trim() || null;
      const raw = data && typeof data === "object"
        ? (data.request_id ?? data.requestId ?? data.RequestID ?? data.RequestId)
        : null;
      if (typeof raw === "string") return raw.trim() || null;
      if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
      return null;
    },
    async disconnect(token) {
      await call("/session/disconnect", { method: "POST", body: "{}" }, token);
    },
    async logout(token) {
      await call("/session/logout", { method: "POST", body: "{}" }, token);
    },
    async status(token) {
      const data = await call<{ connected?: boolean; loggedIn?: boolean; Connected?: boolean; LoggedIn?: boolean; jid?: unknown; JID?: unknown; Jid?: unknown }>(
        "/session/status",
        { method: "GET" },
        token,
      );
      const jid = jidString(data.jid ?? data.JID ?? data.Jid) || null;
      return {
        connected: Boolean(data.connected ?? data.Connected),
        loggedIn: Boolean(data.loggedIn ?? data.LoggedIn),
        jid,
      };
    },
    async qr(token) {
      try {
        const data = await call<{ QRCode?: string }>("/session/qr", { method: "GET" }, token);
        return data.QRCode ?? null;
      } catch {
        return null;
      }
    },
    async pairPhone(token, phone) {
      const data = await call<{ LinkingCode?: string }>(
        "/session/pairphone",
        { method: "POST", body: JSON.stringify({ Phone: phone }) },
        token,
      );
      if (!data.LinkingCode) throw new Error("WuzAPI não devolveu o código de pareamento");
      return data.LinkingCode;
    },
    async conversations(token, limit) {
      try {
        const data = await call<{ chats?: Array<Record<string, unknown>> }>(
          `/chat/conversations?limit=${limit}&offset=0`,
          { method: "GET" },
          token,
        );
        return (data.chats ?? []).map((chat) => ({
          chatJid: String(chat.chat_jid ?? chat.chatJid ?? ""),
          timestamp: chat.timestamp ? String(chat.timestamp) : undefined,
        })).filter((chat) => chat.chatJid);
      } catch {
        return [];
      }
    },
    async listGroups(token) {
      try {
        const data = await call<unknown>("/group/list", { method: "GET" }, token);
        return parseGroupList(data);
      } catch {
        return [];
      }
    },
    async getGroupInfo(token, groupJid) {
      try {
        const data = await call<unknown>(
          "/group/info?groupJID=" + encodeURIComponent(groupJid),
          { method: "GET" },
          token,
        );
        return parseGroupInfo(data);
      } catch {
        return null;
      }
    },
    async listContacts(token) {
      try {
        const data = await call<unknown>("/user/contacts", { method: "GET" }, token);
        return parseContactListDetailed(data);
      } catch {
        return [];
      }
    },
    async getLidForPhone(token, phone) {
      try {
        const data = await call<unknown>(`/user/lid/${encodeURIComponent(phone)}`, { method: "GET" }, token);
        return parseLidResponse(data);
      } catch {
        return null;
      }
    },
    async sendText(token, input) {
      const body: Record<string, unknown> = { Phone: input.phone, Body: input.body };
      if (input.replyTo) {
        body.ContextInfo = { StanzaId: input.replyTo.stanzaId, Participant: input.replyTo.participant };
      }
      const data = await call<{ Id?: string }>("/chat/send/text", { method: "POST", body: JSON.stringify(body) }, token);
      return { id: String(data.Id ?? "") };
    },
    async sendImage(token, input) {
      if (!input.image.startsWith("data:image/")) {
        throw new Error("Imagem precisa usar data URL data:image/...");
      }
      const body: Record<string, unknown> = {
        Phone: input.phone,
        Image: input.image,
        Caption: input.caption ?? "",
      };
      const data = await call<{ Id?: string }>("/chat/send/image", { method: "POST", body: JSON.stringify(body) }, token);
      return { id: String(data.Id ?? "") };
    },
    async sendDocument(token, input) {
      if (!input.document.startsWith("data:application/pdf")) {
        throw new Error("Documento precisa usar data URL data:application/pdf...");
      }
      const body: Record<string, unknown> = {
        Phone: input.phone,
        Document: input.document,
        FileName: input.fileName,
        MimeType: input.mimeType,
        Caption: input.caption ?? "",
      };
      const data = await call<{ Id?: string }>("/chat/send/document", { method: "POST", body: JSON.stringify(body) }, token);
      return { id: String(data.Id ?? "") };
    },
    async downloadMedia(token, kind, media) {
      const limitBytes = MEDIA_DOWNLOAD_LIMITS[kind];
      if (media.fileLength !== undefined && media.fileLength > limitBytes) {
        throw new MediaDownloadLimitError(kind, limitBytes);
      }
      const path = DOWNLOAD_PATHS[kind];
      // A resposta do WuzAPI traz a mídia em base64 dentro de JSON; o teto bruto cobre só a codificação.
      const maxResponseBytes = Math.ceil(limitBytes / 3) * 4 + 64 * 1024;
      try {
        const data = await call<{ Data?: string; data?: string } | string>(
          path,
          {
            method: "POST",
            body: JSON.stringify({
              Url: media.url,
              DirectPath: media.directPath,
              Mimetype: media.mimetype,
              FileSHA256: media.fileSha256,
              FileEncSHA256: media.fileEncSha256,
              FileLength: media.fileLength,
              MediaKey: media.mediaKey,
            }),
          },
          token,
          false,
          { timeoutMs: MEDIA_DOWNLOAD_TIMEOUT_MS, maxResponseBytes },
        );
        const bytes = decodeDownloadPayload(data);
        if (bytes.length > limitBytes) {
          bytes.fill(0);
          throw new MediaDownloadLimitError(kind, limitBytes);
        }
        return bytes;
      } catch (error) {
        if (error instanceof ResponseTooLargeError) throw new MediaDownloadLimitError(kind, limitBytes);
        throw error;
      }
    },
    async downloadAudio(token, media) {
      return this.downloadMedia(token, "audio", media);
    },
  };
}

export function formatPairingCode(code: string): string {
  const compact = code.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  if (compact.length === 8) return `${compact.slice(0, 4)}-${compact.slice(4)}`;
  return code;
}
