import { createHash, randomUUID } from "node:crypto";
import {
  normalizeRetentionHours,
  RETENTION_HOUR_OPTIONS,
  type AppConfig,
  type ChatPermission,
  type PermissionMode,
  type RetentionHours,
} from "./config.js";
import { decryptText, encryptText, keyedHash, opaqueId, randomId, sha256Hex } from "./crypto.js";
import type { Db, DbTransaction } from "./db.js";
import {
  FEEDBACK_MAX_PER_DAY,
  FEEDBACK_MAX_PER_HOUR,
  feedbackError,
  parseFeedbackSentiment,
  sanitizeFeedbackText,
  validateFeedbackText,
  type FeedbackResult,
  type FeedbackSource,
} from "./feedback.js";
import {
  parseHistorySyncEvent,
  parseMessageEvent,
  parsePushNameEvent,
  parseUndecryptableEvent,
  type ParsedMessage,
} from "./events.js";
import {
  IdentityCache,
  LID_NEGATIVE_TTL_MS,
  NAME_RANK_AGENDA,
  NAME_RANK_PUSH_AGENDA,
  NAME_RANK_PUSH_MESSAGE,
  presentLegacy,
  sanitizeIdentityName,
  stripSelfSuffix,
} from "./identity.js";
import { MemoryMessageCache, type CachedEntry, type MessageCache, type TechnicalAnchor } from "./message-cache.js";
import { canRead, initialPermission } from "./permissions.js";
import { isBroadcastJid, isGroupJid, isLidJid, normalizeChatJid, phoneFromJid } from "./phone.js";
import {
  parseTagColorInput,
  resolveTagColor,
  TagError,
  tagNameNormalized,
  TAG_BULK_MCP_MAX,
  TAG_BULK_PANEL_MAX,
  TAG_ERROR_ADD_REMOVE_OVERLAP,
  TAG_ERROR_ASSISTANT_DISABLED,
  TAG_ERROR_CHAT_INVALID,
  TAG_ERROR_CHAT_LIMIT,
  TAG_ERROR_CHAT_TAGS_MISMATCH,
  TAG_ERROR_DISCONNECTED,
  TAG_ERROR_DUPLICATE,
  TAG_ERROR_INTERNAL,
  TAG_ERROR_INVALID_DATA,
  TAG_ERROR_LIMIT_REACHED,
  TAG_ERROR_NO_CHATS,
  TAG_ERROR_NO_TAGS,
  TAG_ERROR_NOT_FOUND,
  TAG_ERROR_TOO_MANY_MCP,
  TAG_ERROR_TOO_MANY_PANEL,
  TAG_ERROR_WEBHOOK_FILTER_DELETE,
  TAG_ERROR_WEBHOOK_FILTER_LINK,
  TAG_FILTER_MAX,
  TAG_MAX_PER_CHAT,
  TAG_MAX_PER_USER,
  TAG_CLIENT_NAME_MAX,
  normalizeTagName,
  validateTagColor,
  validateTagFilter,
  validateTagIdentifier,
  validateTagName,
  type TagsMatchMode,
  type TagStoredColorKey,
} from "./tags.js";
import { assertCanSend, contentHash, SendBlockedError } from "./send-guard.js";
import { createMemoryMediaUploadStore, mediaContentHash, type MediaUploadStore, type OutgoingMediaMime } from "./media-send.js";
import {
  analyzeMedia,
  LANGUAGE_RE,
  MEDIA_BUSY_MESSAGE,
  MEDIA_KINDS,
  MEDIA_LIMITS,
  MediaAccessError,
  acquireMediaSlot,
  tryAcquireMediaSlot,
  prepareAudioForTranscription,
  isTimeoutError,
  DEFAULT_TRANSCRIBE_MAX_SECONDS,
  type MediaAnalysis,
} from "./media.js";
import { transcribeAndDiscard, type Transcriber } from "./transcribe.js";
import { chatDisplayLabel, obfuscatePhone } from "./views/layout.js";
import { isDownloadableMedia, type MediaDescriptor, type WuzapiClient } from "./wuzapi.js";

export { LID_NEGATIVE_TTL_MS, RETENTION_HOUR_OPTIONS, normalizeRetentionHours };

/** Linha de telemetria de uma chamada MCP. Nunca contém conteúdo, busca, nomes, telefones ou JIDs. */
export interface McpCallLogEntry {
  userId: string;
  clientId: string | null;
  clientName: string | null;
  toolName: string;
  outcome: string;
  errorCode: string | null;
  latencyMs: number;
  resultCount: number | null;
  isGroup: boolean | null;
  retentionHours: number | null;
  syncStatus: string | null;
}

/** Resumo de uso do MCP exibido no popover do status do número (somente metadados). */
export interface McpUsageSummary {
  /** Consultas de leitura/sincronização (list_chats, get_messages, search_messages, sync_chat_history, get_media) na janela. */
  queries7d: number;
  /** Envios bem-sucedidos pelo assistente (send_message com outcome ok) na janela. */
  sentMessages7d: number;
  /** Todas as chamadas MCP na janela. */
  totalCalls7d: number;
  lastCallAt: Date | null;
  lastClientName: string | null;
}

export interface HistorySyncResult {
  /** Mensagens reconhecidas no lote. */
  parsed: number;
  /** Mensagens do lote presentes no cache após a importação (inclui as que já existiam). */
  stored: number;
  /** Mensagens descartadas por estarem fora da retenção do usuário. */
  skippedOld: number;
}

/** Metadados mínimos de uma mensagem nova ao vivo para o debounce do webhook de saída. Nunca inclui conteúdo. */
export interface LiveMessageForOutboundWebhook {
  chatJid: string;
  isGroup: boolean;
  sentAt: Date;
  mentionsMe: boolean;
}

/** Gancho em processo do webhook de saída; falhas aqui nunca interrompem a ingestão. */
export interface OutboundWebhookSink {
  handleLiveMessage(userId: string, message: LiveMessageForOutboundWebhook): void | Promise<void>;
  cancelUser(userId: string): void;
}

export interface UserRow {
  id: string;
  email: string;
  clerk_user_id: string | null;
  permission_mode: PermissionMode;
  retention_hours: number;
}

/** Conversa com o JID descriptografado apenas em memória. */
export interface ChatRow {
  user_id: string;
  jid: string;
  name: string | null;
  is_group: boolean;
  permission: ChatPermission;
  last_message_at: Date | string | null;
}

interface ChatDbRow {
  user_id: string;
  jid_hash: string;
  jid_enc: string;
  name: string | null;
  is_group: boolean;
  permission: ChatPermission;
  last_message_at: Date | string | null;
}

interface AnchorChatRow {
  jid_hash: string;
  is_group: boolean;
  permission: ChatPermission;
  sync_anchor_enc: string | null;
}

interface PendingAnchorRow {
  chat_hash: string;
  anchor_enc: string;
}

export interface AccountRow {
  user_id: string;
  phone_hash: string | null;
  phone_enc: string | null;
  wuzapi_user_id: string | null;
  wuzapi_token_enc: string;
  webhook_secret_hash: string;
  status: string;
  pairing_code: string | null;
}

export interface OAuthCodeRow {
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string | null;
  scope: string;
}

export interface OAuthTokenRow {
  client_id: string;
  user_id: string;
  resource: string;
  scope: string;
}

export interface ActiveAgentRow {
  client_id: string;
  client_name: string | null;
  scope: string;
  expires_at: Date | string;
  refresh_expires_at: Date | string | null;
  token_count: number;
}

export interface PrivacySummary {
  totalChats: number;
  blockedChats: number;
  readOnlyChats: number;
  replyChats: number;
  groupChats: number;
  cachedMessages: number;
  oldestMessageAt: string | null;
  nextExpiryAt: string | null;
  storedMediaFiles: 0;
  activeAgentsCount: number;
}

/** Contagens dos chips de filtro de uma aba (individuais ou grupos). */
export interface ChatListCounts {
  all: number;
  reply: number;
  read: number;
  blocked: number;
}

/** Tag pronta para os chips da conversa, com cores já validadas para exibição. */
export interface ChatPageTag {
  id: string;
  name: string;
  colorKey: TagStoredColorKey;
  colorHex: string | null;
  bg: string;
  fg: string;
  createdBy: TagOrigin;
  createdByClientName: string | null;
  /** Origem do vínculo conversa <-> tag (para a indicação discreta do assistente). */
  linkCreatedBy?: TagOrigin;
  linkCreatedByClientName?: string | null;
}

export type ChatPageItem = ChatRow & { opaqueId: string; tags: ChatPageTag[] };

/** Página da lista de conversas: itens prontos para a UI + contagens da aba. */
export interface ChatPageResult {
  items: ChatPageItem[];
  total: number;
  hasMore: boolean;
  nextOffset: number;
  counts: ChatListCounts;
}

export type ChatFilter = "all" | "reply" | "read" | "blocked";

export interface ChatPageOptions {
  isGroup: boolean;
  filter?: ChatFilter;
  query?: string;
  /** Filtro opcional por ids de tags. */
  tagIds?: string[];
  tagsMatch?: TagsMatchMode;
  limit?: number;
  offset?: number;
}

export type TagOrigin = "user" | "assistant";
export type TagActivityAction = "create" | "rename" | "recolor" | "delete" | "assign" | "remove" | "update_links";

export interface TagRecord {
  id: string;
  user_id: string;
  name: string;
  name_normalized: string;
  color_key: TagStoredColorKey;
  color_hex: string | null;
  created_by: TagOrigin;
  created_by_client_name: string | null;
  updated_by: TagOrigin;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface AssistantTagActivityRecord {
  user_id: string;
  action: TagActivityAction;
  changed_count: number;
  client_name: string | null;
  changed_at: Date | string;
}

export interface CreateTagInput {
  name: unknown;
  color?: unknown;
  idempotent?: boolean;
  origin?: TagOrigin;
  createdBy?: TagOrigin;
  clientName?: string | null;
}

export interface CreateTagResult {
  tag: TagRecord;
  created: boolean;
  colorMismatch: boolean;
}

export interface UpdateTagInput {
  tagId?: string;
  tag_id?: string;
  name?: unknown;
  color?: unknown;
  origin?: TagOrigin;
  clientName?: string | null;
}

export interface RenameTagInput {
  tagId?: string;
  tag_id?: string;
  name?: string;
  newName?: unknown;
  new_name?: unknown;
  origin?: TagOrigin;
  clientName?: string | null;
}

export interface RecolorTagInput {
  tagId?: string;
  tag_id?: string;
  name?: string;
  color?: unknown;
  origin?: TagOrigin;
  clientName?: string | null;
}

export interface DeleteTagInput {
  tagId?: string;
  tag_id?: string;
  name?: string;
  origin?: TagOrigin;
  clientName?: string | null;
}

export interface AssignChatTagsInput {
  chatJids?: string[];
  jids?: string[];
  chats?: string[];
  chatHashes?: string[];
  jidHashes?: string[];
  hashes?: string[];
  add?: string[];
  remove?: string[];
  origin?: TagOrigin;
  clientName?: string | null;
}

export interface AssignChatTagsResult {
  updated: number;
  unchanged: number;
  addedLinks: number;
  removedLinks: number;
  added_links: number;
  removed_links: number;
  action: TagActivityAction | null;
}

export interface DeleteTagResult {
  tag: TagRecord;
  deleted: true;
  affectedChats: number;
}

/** Tag exposta ao MCP (somente metadados da conta e contagem de conversas legíveis). */
export interface McpReadableTag {
  tag_id: string;
  name: string;
  color: string;
  chat_count: number;
  used_in_webhook: boolean;
}

export type McpReadableChat = ChatRow & { tags: string[] };

export interface McpChatListOptions {
  tags?: unknown;
  tagsMatch?: unknown;
  limit?: number;
}

export interface McpChatListResult {
  chats: McpReadableChat[];
  unknownTags: string[];
}

export interface McpSearchMessagesOptions {
  tags?: unknown;
  tagsMatch?: unknown;
}

export interface McpSearchMessagesResult {
  hits: Array<Record<string, unknown>>;
  unknownTags: string[];
}

export interface McpMessagesResult {
  messages: Array<Record<string, unknown>>;
  tags: string[];
}

interface McpChatRowRef {
  hash: string;
  chat: ChatRow;
}

interface McpConversationGroup {
  /** Todos os hashes conhecidos da conversa (inclusive aliases sem linha em chats). */
  hashes: string[];
  /** Linhas existentes em chats (sem broadcasts). */
  rows: McpChatRowRef[];
  readable: boolean;
  representative: McpChatRowRef | null;
}

interface TagGraphChatRow {
  jid_hash: string;
  jid_enc: string;
  is_group: boolean;
  permission: ChatPermission;
}

interface SqlQuerier {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

const TAG_COLUMNS =
  "id, user_id, name, name_normalized, color_key, color_hex, created_by, created_by_client_name, updated_by, created_at, updated_at";
const TAG_ALIAS_MAX_HOPS = 8;

function normalizeTagOrigin(value: unknown): TagOrigin {
  if (value === undefined || value === null || value === "") return "user";
  if (value === "assistant" || value === "user") return value;
  throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
}

function sanitizeTagClientName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, TAG_CLIENT_NAME_MAX);
  return trimmed || null;
}

export interface PrivacySummaryOptions {
  /** Quando false, não consulta o cache efêmero (retorna zeros para mensagens). */
  includeMessageCache?: boolean;
  /** Quando informado, evita a consulta de agentes ativos. */
  activeAgentsCount?: number;
}

/** Mensagem descriptografada em memória, vinda do cache efêmero. */
interface CachedMessage {
  chatJid: string;
  waId: string;
  senderJid: string | null;
  senderName: string | null;
  fromMe: boolean;
  kind: string;
  text: string;
  media: MediaDescriptor | null;
  sentAt: string;
  expiresAt: string;
  /** Entrada criada a partir de uma edição sem a original no cache; não deve virar âncora. */
  edited?: boolean;
  senderAltJid?: string | null;
  mentionJids?: string[];
  mentionAllHint?: boolean;
  groupMentionLabels?: string[];
  pollOptions?: string[];
  pollVotes?: Record<string, string[]>;
  contentType?: string;
  readable?: boolean;
  unsupported?: boolean;
  undecryptable?: boolean;
  groupMentioned?: boolean;
}

const USER_COLUMNS = "id, email, clerk_user_id, permission_mode, retention_hours";
const CHAT_COLUMNS = "user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at";
const HOUR_MS = 60 * 60 * 1000;

/**
 * Limite efetivo de mensagens por conversa: a base vale para até 24h e escala
 * em degraus inteiros de 24h (3× para 72h, 5× para 120h, 7× para 168h), somando
 * o extra fixo opcional (mensagens trazidas sob demanda).
 */
export function messageCapForRetention(base: number, hours: RetentionHours, extra = 0): number {
  const multiplier = Math.max(1, Math.ceil(hours / 24));
  return base * multiplier + extra;
}
/** Marcadores de mensagens apagadas são só identificadores e duram sempre a retenção máxima (168h). */
const ERASED_MARKER_TTL_MS = 168 * HOUR_MS;
/** Validade de um pedido de HistorySync sob demanda aguardando o webhook. */
export const ON_DEMAND_REQUEST_TTL_MS = 60_000;
/** Mensagens além da retenção trazidas por sync_chat_history ficam 1h em memória. */
export const ON_DEMAND_OLDER_TTL_MS = HOUR_MS;
/** Espera máxima da tool sync_chat_history pelo webhook HistorySync. */
export const ON_DEMAND_WAIT_MS = 10_000;
/** Validade do pedido de mensagem indisponível (request_id) aguardando o webhook Message. */
const UNAVAILABLE_REQUEST_TTL_MS = 60_000;
/** Deduplicação por id de mensagem e limite por hora dos pedidos de mensagem indisponível. */
const UNAVAILABLE_DEDUPE_MS = 10 * 60 * 1000;
const UNAVAILABLE_MAX_PER_HOUR = 20;
/** Espera curta extra pela resposta da mensagem mais recente, dentro da janela compartilhada. */
const UNAVAILABLE_RESPONSE_GRACE_MS = 1_000;
export const LATEST_MESSAGE_REQUEST_NOTE =
  "A mensagem mais recente desta conversa foi pedida ao celular e pode levar alguns segundos para chegar; chame get_messages novamente em instantes.";
/** Máximo de conversas por clique no botão "Sincronizar histórico agora". */
export const SYNC_BUTTON_MAX_CHATS = 20;
const SYNC_BUTTON_SPACING_MS = 250;
/** Recuperação após perda da memória temporária: pedidos de histórico por minuto no servidor e por hora por conta. */
const RECOVERY_SERVER_REQUESTS_PER_MINUTE = 20;
const RECOVERY_USER_REQUESTS_PER_HOUR = 30;
/** Margem no limite por conversa para acomodar mensagens antigas pedidas sob demanda. */
export const ON_DEMAND_EXTRA_CAP = 200;
/**
 * Se o lote de HistorySync voltar com a mensagem mais nova mais de 6h antes
 * da âncora usada, tratamos como possível lacuna: avisamos o agente e mantemos
 * a âncora original em memória temporária para a próxima chamada não pular o intervalo.
 */
export const SYNC_GAP_THRESHOLD_MS = 6 * HOUR_MS;
const SYNC_GAP_NOTE =
  "Atenção: o lote retornado é bem mais antigo que a mensagem de referência e pode haver uma lacuna (buraco) no histórico entre eles. " +
  "A referência original foi mantida em memória temporária para a próxima sincronização não pular esse intervalo. " +
  "Se quiser ancorar em uma mensagem específica, informe before_message_id.";
const SYNC_GAP_REUSED_NOTE =
  "Atenção: ainda pode haver uma lacuna (buraco) no histórico desta conversa; a sincronização reutilizou a referência anterior para não pular o intervalo. " +
  "Se quiser ancorar em uma mensagem específica, informe before_message_id.";
/** Tolerância para diferenças de segundos entre last_message_at e o horário da mensagem. */
const RECENT_GAP_TOLERANCE_MS = 5 * 60 * 1000;
const RECENT_GAP_NOTE =
  "As mensagens mais recentes dessa conversa provavelmente não chegaram ao Zapiro. " +
  "Qualquer mensagem nova na conversa, ou encaminhar a mensagem que falta para o próprio número (conversa com você mesmo), faz essas mensagens chegarem.";
/** Retenção máxima das âncoras pendentes de conversas que ainda não existem. */
export const PENDING_ANCHOR_RETENTION_DAYS = 30;

interface OnDemandRequest {
  chatJid: string;
  altChatJid: string | null;
  allowOlderThanRetention: boolean;
  expiresAtMs: number;
  arrived: boolean;
  imported: number;
  importedOlder: number;
  waiters: Array<() => void>;
  anchor: TechnicalAnchor;
  anchorSource: SyncAnchor["source"];
  gapDetected: boolean;
  gapNote: string | null;
}

interface PendingUnavailableRequest {
  requestIds: string[];
  chatJid: string;
  aliases: string[];
  waId: string;
  senderJid: string;
  alternateSenderJid: string | null;
  alternateTried: boolean;
  expiresAtMs: number;
  fulfilled: boolean;
  waiters: Array<() => void>;
}

interface UnavailableQuotaState {
  byMessageId: Map<string, number>;
  timestamps: number[];
}

interface GapAnchorState {
  anchor: TechnicalAnchor;
  source: SyncAnchor["source"];
  /** Horário da mensagem mais nova do lote antigo que abriu a lacuna. */
  oldBoundaryMs: number;
  expiresAtMs: number;
  /** Hashes da conversa (JID do pedido e alias @lid/telefone) onde este estado foi gravado. */
  chatHashes: string[];
}

export interface SyncAnchor extends TechnicalAnchor {
  source: "cache" | "anchor";
}

export type RecentSyncResult =
  | { status: "disconnected" }
  | { status: "no_anchor"; requested: 0 }
  | { status: "requested"; requested: number; failed: number };

export type ChatHistorySyncResult =
  | { status: "blocked" }
  | { status: "disconnected" }
  | { status: "no_anchor" }
  | { status: "request_failed" }
  | {
      status: "synced" | "pending";
      imported: number;
      importedOlder: number;
      anchorSource: SyncAnchor["source"];
      messages: Array<Record<string, unknown>>;
      retentionHours: number;
      /** true quando foi detectada possível lacuna no lote retornado. */
      gapDetected?: boolean;
      /** true quando a última atividade conhecida da conversa é mais nova que a mensagem mais nova disponível. */
      recentGapSuspected?: boolean;
      /** true quando a mensagem mais recente conhecida foi pedida ao celular pelo id. */
      latestMessageRequested?: boolean;
      /** Nota em PT-BR para o agente quando há possível lacuna. */
      note?: string;
    };

export type EmptyReadReason =
  | "outside_retention"
  | "memory_cleared"
  | "just_allowed"
  | "no_match"
  | "no_cached_messages";

/** Explicação em PT-BR para leituras vazias (get_messages e search_messages). */
export interface EmptyReadExplanation {
  empty_reason: EmptyReadReason;
  empty_reason_text: string;
  suggest_sync: boolean;
  sync_hint?: string;
}

/**
 * Nome que é só um telefone não é gravado: a UI já mostra a máscara 4+4 a
 * partir do JID. Usado tanto pelo upsert individual quanto pela importação em
 * massa de contatos, que nunca pode guardar telefone em texto claro.
 */
export function sanitizeChatName(value: string | null | undefined): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  // Só dígitos e pontuação típica de telefone (+, parênteses, espaço, ponto,
  // hífen) com 8+ dígitos: "(11) 98888-7777" também é telefone.
  if (/^[\d+().\-\s]+$/.test(raw) && raw.replace(/\D/g, "").length >= 8) return null;
  return raw;
}

export class Store {
  private readonly feedbackLocks = new Map<string, Promise<void>>();
  readonly messages: MessageCache;
  readonly mediaUploads: MediaUploadStore;

  constructor(
    readonly db: Db,
    readonly config: AppConfig,
    readonly wuzapi: WuzapiClient,
    readonly transcriber: Transcriber,
    messages?: MessageCache,
    mediaUploads?: MediaUploadStore,
  ) {
    this.messages = messages ?? new MemoryMessageCache();
    this.mediaUploads = mediaUploads ?? createMemoryMediaUploadStore();
    this.identity = new IdentityCache((userId, lidJid, phoneJid) => {
      this.enqueueTagAliasPair(userId, lidJid, phoneJid);
    });
  }

  /** Fila por conta: serializa a importação do HistorySync com "apagar cache" e mudanças de privacidade. */
  private readonly userQueues = new Map<string, Promise<unknown>>();
  /**
   * Mensagens apagadas pelo usuário ("apagar cache" ou retenção reduzida) depois de enviadas.
   * Um HistorySync atrasado ou reenviado pelo WuzAPI não pode trazê-las de volta. Só em memória.
   */
  private readonly erasedMessages = new Map<string, Map<string, number>>();
  /** Pedidos de HistorySync sob demanda ativos, por conta. Só em memória temporária. */
  private readonly onDemandRequests = new Map<string, OnDemandRequest[]>();
  /** Recuperação automática depois que a memória temporária perde os dados. Só em memória do processo. */
  private readonly cacheRecovery = {
    epoch: null as string | null,
    pending: false,
    running: null as Promise<void> | null,
    doneUsers: new Set<string>(),
    requestedChats: new Set<string>(),
    userRuns: new Map<string, number[]>(),
    serverRuns: [] as number[],
  };
  /**
   * Âncoras de lotes antigos que abriram uma possível lacuna, por conta e hash de conversa.
   * Fica só em memória temporária do processo: enquanto não houver mensagem real no cache
   * entre o lote antigo e a âncora salva, a próxima chamada reutiliza essa âncora em vez
   * da mensagem antiga recém-importada (que faria a busca pular a lacuna).
   */
  private readonly gapAnchors = new Map<string, Map<string, GapAnchorState>>();
  /** Pedidos de mensagem indisponível aguardando o webhook Message, por conta. */
  private readonly pendingUnavailable = new Map<string, PendingUnavailableRequest[]>();
  /** Deduplicação e limite horário dos pedidos de mensagem indisponível, por conta. */
  private readonly unavailableQuota = new Map<string, UnavailableQuotaState>();
  /** Diretório LID <-> telefone e nomes em memória temporária do processo. */
  private readonly identity: IdentityCache;
  /** Pares LID <-> telefone aprendidos e ainda não gravados em chat_tag_aliases. */
  private readonly pendingTagAliases = new Map<string, Map<string, { lidJid: string; phoneJid: string }>>();
  /** Serializa escritas de tags, vínculos e aliases persistentes por conta. */
  private readonly tagWriteQueues = new Map<string, Promise<void>>();
  private readonly identityInFlight = new Map<string, Promise<void>>();
  private readonly identityContactsSyncedAt = new Map<string, number>();
  private readonly identityContactsRetryAt = new Map<string, number>();
  private readonly identityGroupInfoTimes = new Map<string, number[]>();
  private readonly identityGroupInfoFailedAt = new Map<string, number>();
  private outboundWebhookSink: OutboundWebhookSink | null = null;

  setOutboundWebhookSink(sink: OutboundWebhookSink | null): void {
    this.outboundWebhookSink = sink;
  }

  cancelOutboundWebhookForUser(userId: string): void {
    try {
      this.outboundWebhookSink?.cancelUser(userId);
    } catch {
      // Cancelamento é auxiliar: o wipe segue mesmo se o gancho falhar.
    }
  }

  private async emitLiveMessageForOutbound(userId: string, parsed: ParsedMessage): Promise<void> {
    if (
      !this.outboundWebhookSink ||
      parsed.fromMe ||
      isBroadcastJid(parsed.chatJid) ||
      parsed.revokeTargetId ||
      parsed.pollVoteTargetId ||
      parsed.editTargetId
    ) {
      return;
    }
    try {
      const account = await this.getAccount(userId);
      const ownerPhone = (account ? this.accountPhone(account) : null) ?? this.identity.ownerPhone(userId);
      if (ownerPhone) this.identity.rememberOwnerPhone(userId, ownerPhone);
      const mentionResult = this.identity.applyMentions(userId, {
        text: parsed.text,
        mentionJids: parsed.mentionJids ?? [],
        groupMentionLabels: parsed.groupMentionLabels ?? [],
        mentionAllHint: parsed.mentionAllHint === true,
        groupJid: parsed.isGroup ? parsed.chatJid : null,
        ownerPhone,
        ownerLid: this.identity.ownerLid(userId),
      });
      // Antes de entregar ao webhook, persiste os pares LID <-> telefone
      // relevantes para tags; em falha, o aviso não é entregue.
      await this.flushPendingTagAliases(userId);
      await this.outboundWebhookSink.handleLiveMessage(userId, {
        chatJid: parsed.chatJid,
        isGroup: parsed.isGroup,
        sentAt: parsed.sentAt,
        mentionsMe: mentionResult.mentionsMe,
      });
    } catch {
      // O webhook de saída nunca pode derrubar a ingestão nem o POST /webhooks/wuzapi.
    }
  }

  async withUserQueue<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.userQueues.get(userId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.userQueues.set(userId, tail);
    try {
      return await run;
    } finally {
      if (this.userQueues.get(userId) === tail) this.userQueues.delete(userId);
    }
  }

  private erasedKey(chatHash: string, waId: string): string {
    return `${chatHash}:${waId}`;
  }

  private rememberErased(userId: string, entries: CachedEntry[], nowMs: number): void {
    if (entries.length === 0) return;
    let erased = this.erasedMessages.get(userId);
    if (!erased) {
      erased = new Map();
      this.erasedMessages.set(userId, erased);
    }
    for (const entry of entries) erased.set(this.erasedKey(entry.chatHash, entry.waId), nowMs + ERASED_MARKER_TTL_MS);
  }

  private wasErased(userId: string, chatJid: string, altChatJid: string | null, waId: string, nowMs: number): boolean {
    const erased = this.erasedMessages.get(userId);
    if (!erased) return false;
    for (const [key, until] of erased) {
      if (until <= nowMs) erased.delete(key);
    }
    if (erased.size === 0) {
      this.erasedMessages.delete(userId);
      return false;
    }
    if (erased.has(this.erasedKey(this.jidHash(chatJid), waId))) return true;
    return Boolean(altChatJid && erased.has(this.erasedKey(this.jidHash(altChatJid), waId)));
  }

  private get key(): Buffer {
    return this.config.messageEncryptionKey;
  }

  private parsePersistedAnchor(blob: string | null | undefined): TechnicalAnchor | null {
    if (!blob) return null;
    try {
      const raw = JSON.parse(decryptText(this.key, blob)) as Record<string, unknown>;
      if (typeof raw.id !== "string" || !raw.id) return null;
      if (typeof raw.fromMe !== "boolean") return null;
      if (typeof raw.ts !== "number" || !Number.isFinite(raw.ts)) return null;
      const senderJid = typeof raw.sender === "string" && raw.sender.trim() ? raw.sender.trim() : undefined;
      return { waId: raw.id, fromMe: raw.fromMe, sentAtMs: raw.ts, ...(senderJid ? { senderJid } : {}) };
    } catch {
      return null;
    }
  }

  /** Mesmo payload cifrado de chats.sync_anchor_enc (id, direção, horário e remetente; nunca conteúdo). */
  private encodePersistedAnchor(anchor: TechnicalAnchor): string {
    return encryptText(
      this.key,
      JSON.stringify({
        id: anchor.waId,
        fromMe: anchor.fromMe,
        ts: anchor.sentAtMs,
        ...(anchor.senderJid ? { sender: anchor.senderJid } : {}),
      }),
    );
  }

  private normalizeAnchor(anchor: TechnicalAnchor): TechnicalAnchor | null {
    if (!anchor.waId || !Number.isFinite(anchor.sentAtMs)) return null;
    const senderJid = anchor.senderJid?.trim();
    return {
      waId: anchor.waId,
      fromMe: anchor.fromMe,
      sentAtMs: anchor.sentAtMs,
      ...(senderJid ? { senderJid } : {}),
    };
  }

  /** Compara o conteúdo decifrado (o blob cifrado muda a cada escrita por usar IV aleatório). */
  private sameAnchor(a: TechnicalAnchor | null | undefined, b: TechnicalAnchor | null | undefined): boolean {
    if (!a || !b) return !a && !b;
    return a.waId === b.waId && a.fromMe === b.fromMe && a.sentAtMs === b.sentAtMs && a.senderJid === b.senderJid;
  }

  /** Mantém sempre a âncora mais recente; em empate preserva a existente e completa o remetente. */
  private mergeAnchor(existing: TechnicalAnchor | null, incoming: TechnicalAnchor | null): TechnicalAnchor | null {
    if (!existing) return incoming ? { ...incoming } : null;
    if (!incoming) return { ...existing };
    if (existing.sentAtMs > incoming.sentAtMs) return { ...existing };
    if (existing.sentAtMs === incoming.sentAtMs) {
      if (existing.waId !== incoming.waId) return { ...existing };
      const senderJid = incoming.senderJid ?? existing.senderJid;
      if (existing.fromMe === incoming.fromMe && senderJid === existing.senderJid) return { ...existing };
      return { ...incoming, ...(senderJid ? { senderJid } : {}) };
    }
    if (existing.waId === incoming.waId && !incoming.senderJid && existing.senderJid) {
      return { ...incoming, senderJid: existing.senderJid };
    }
    return { ...incoming };
  }

  private newestAnchor(candidates: Array<TechnicalAnchor | null | undefined>): TechnicalAnchor | null {
    let latest: TechnicalAnchor | null = null;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const normalized = this.normalizeAnchor(candidate);
      if (!normalized) continue;
      latest = this.mergeAnchor(latest, normalized);
    }
    return latest;
  }

  private async readRedisAnchor(userId: string, chatHash: string): Promise<TechnicalAnchor | null> {
    try {
      return await this.messages.getAnchor(userId, chatHash);
    } catch {
      return null;
    }
  }

  /** Lê a referência técnica persistida (id, direção e horário; nunca conteúdo). Falha ou blob inválido = null. */
  private async readPersistedAnchor(userId: string, chatHash: string): Promise<TechnicalAnchor | null> {
    try {
      const result = await this.db.query<{ sync_anchor_enc: string | null }>(
        "SELECT sync_anchor_enc FROM chats WHERE user_id = $1 AND jid_hash = $2",
        [userId, chatHash],
      );
      return this.parsePersistedAnchor(result.rows[0]?.sync_anchor_enc ?? null);
    } catch {
      return null;
    }
  }

  /** JIDs relacionados da mesma conversa 1:1: o próprio, o alias do evento e o par conhecido em memória. */
  private relatedChatJids(userId: string, chatJid: string, altChatJid?: string | null): string[] {
    const out: string[] = [];
    const add = (jid: string | null | undefined): void => {
      if (!jid) return;
      const normalized = normalizeChatJid(jid);
      if (!normalized || out.includes(normalized)) return;
      out.push(normalized);
    };
    add(chatJid);
    add(altChatJid);
    for (let i = 0; i < out.length; i += 1) {
      add(this.identity.aliasOf(userId, out[i]));
    }
    return out;
  }

  private actionChatHashesForUser(
    userId: string,
    chatJid: string,
    altChatJid: string | null | undefined,
  ): string[] {
    return Array.from(new Set(this.relatedChatJids(userId, chatJid, altChatJid).map((jid) => this.jidHash(jid))));
  }

  private async deletePendingRows(tx: DbTransaction, userId: string, hashes: string[]): Promise<void> {
    const unique = Array.from(new Set(hashes)).sort();
    if (unique.length === 0) return;
    const placeholders = unique.map((_, i) => `$${i + 2}`).join(", ");
    await tx.query(
      `DELETE FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash IN (${placeholders})`,
      [userId, ...unique],
    );
  }

  /**
   * Grava a referência persistida de forma atômica: trava a linha da conversa e as linhas
   * dos aliases conhecidos, relê o modo do usuário e as permissões sob o lock, e só grava
   * se a conversa (e qualquer alias conhecido) continuar legível. A âncora resultante é
   * sempre a mais recente entre a nova, as já gravadas (conversa, aliases e pendentes) e a
   * âncora técnica do cache. Se um alias conhecido estiver bloqueado, não grava e limpa a
   * referência das linhas e as pendências relacionadas.
   * Quando a conversa ainda não tem linha, guarda a âncora em pending_sync_anchors (nunca
   * cria conversa só para armazenar a referência).
   */
  private async writePersistedAnchor(
    userId: string,
    chatJid: string,
    anchor: TechnicalAnchor,
    altChatJid?: string | null,
  ): Promise<void> {
    try {
      const normalizedIncoming = this.normalizeAnchor(anchor);
      if (!normalizedIncoming) return;
      const related = this.relatedChatJids(userId, chatJid, altChatJid);
      if (related.length === 0) return;
      const hashes = Array.from(new Set(related.map((jid) => this.jidHash(jid)))).sort();
      const placeholders = hashes.map((_, i) => `$${i + 2}`).join(", ");
      // A âncora do cache pode ser mais nova que a mensagem que disparou a gravação.
      const redisAnchors = await Promise.all(hashes.map((hash) => this.readRedisAnchor(userId, hash)));
      await this.db.transaction(async (tx) => {
        const userResult = await tx.query<{ permission_mode: PermissionMode }>(
          "SELECT permission_mode FROM users WHERE id = $1 FOR UPDATE",
          [userId],
        );
        const mode = userResult.rows[0]?.permission_mode;
        if (!mode) return;
        const rows = await tx.query<AnchorChatRow>(
          `SELECT jid_hash, is_group, permission, sync_anchor_enc
           FROM chats WHERE user_id = $1 AND jid_hash IN (${placeholders})
           ORDER BY jid_hash FOR UPDATE`,
          [userId, ...hashes],
        );
        const pendingRows = await tx.query<PendingAnchorRow>(
          `SELECT chat_hash, anchor_enc
           FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash IN (${placeholders})
           ORDER BY chat_hash FOR UPDATE`,
          [userId, ...hashes],
        );
        const unreadable = rows.rows.some(
          // canRead decide só por modo e permissão; o JID não é necessário aqui.
          (row) => !canRead(mode, { jid: "", isGroup: row.is_group, permission: row.permission }),
        );
        if (unreadable) {
          if (rows.rows.length > 0) {
            const rowHashes = rows.rows.map((row) => row.jid_hash);
            const rowPlaceholders = rowHashes.map((_, i) => `$${i + 2}`).join(", ");
            await tx.query(
              `UPDATE chats SET sync_anchor_enc = NULL WHERE user_id = $1 AND jid_hash IN (${rowPlaceholders})`,
              [userId, ...rowHashes],
            );
          }
          await this.deletePendingRows(tx, userId, hashes);
          return;
        }
        const latest = this.newestAnchor([
          ...rows.rows.map((row) => this.parsePersistedAnchor(row.sync_anchor_enc)),
          ...pendingRows.rows.map((row) => this.parsePersistedAnchor(row.anchor_enc)),
          ...redisAnchors,
          normalizedIncoming,
        ]);
        if (!latest) return;
        if (rows.rows.length === 0) {
          const pendingByHash = new Map(
            pendingRows.rows.map((row) => [row.chat_hash, this.parsePersistedAnchor(row.anchor_enc)]),
          );
          const encrypted = this.encodePersistedAnchor(latest);
          for (const hash of hashes) {
            if (this.sameAnchor(pendingByHash.get(hash), latest)) continue;
            await tx.query(
              `INSERT INTO pending_sync_anchors (user_id, chat_hash, anchor_enc, created_at, updated_at)
               VALUES ($1, $2, $3, NOW(), NOW())
               ON CONFLICT (user_id, chat_hash) DO UPDATE
               SET anchor_enc = EXCLUDED.anchor_enc, updated_at = NOW()`,
              [userId, hash, encrypted],
            );
          }
          return;
        }
        const encrypted = this.encodePersistedAnchor(latest);
        for (const row of rows.rows) {
          if (this.sameAnchor(this.parsePersistedAnchor(row.sync_anchor_enc), latest)) continue;
          await tx.query(
            "UPDATE chats SET sync_anchor_enc = $3 WHERE user_id = $1 AND jid_hash = $2",
            [userId, row.jid_hash, encrypted],
          );
          row.sync_anchor_enc = encrypted;
        }
        await this.deletePendingRows(tx, userId, hashes);
      });
    } catch {
      // Referência é auxiliar: uma falha nunca interrompe a ingestão.
    }
  }

  /**
   * Aplica âncoras pendentes (e sincroniza a âncora técnica do cache quando mais nova) às
   * linhas de conversa existentes e legíveis. Usado na criação de conversa (upsertChat,
   * importação de contatos) e na leitura das operações de sincronização para reparar bancos
   * antigos. Trava a linha do usuário para serializar com a gravação de pendentes.
   */
  private async reconcilePendingAnchors(
    userId: string,
    chatJids: string[],
    options?: { pendingOnly?: boolean },
  ): Promise<void> {
    try {
      let groups: string[][] = [];
      const allHashes = new Set<string>();
      for (const jid of chatJids) {
        const normalized = normalizeChatJid(jid);
        if (!normalized || isBroadcastJid(normalized)) continue;
        const hashes = Array.from(new Set(this.relatedChatJids(userId, normalized).map((j) => this.jidHash(j))));
        if (hashes.length === 0) continue;
        groups.push(hashes);
        for (const hash of hashes) allHashes.add(hash);
      }
      if (groups.length === 0) return;
      if (options?.pendingOnly) {
        const candidateHashes = Array.from(allHashes).sort();
        const candidatePlaceholders = candidateHashes.map((_, i) => `$${i + 2}`).join(", ");
        const pending = await this.db.query<{ chat_hash: string }>(
          `SELECT chat_hash FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash IN (${candidatePlaceholders})`,
          [userId, ...candidateHashes],
        );
        const pendingHashes = new Set(pending.rows.map((row) => row.chat_hash));
        if (pendingHashes.size === 0) return;
        groups = groups.filter((hashes) => hashes.some((hash) => pendingHashes.has(hash)));
        if (groups.length === 0) return;
        allHashes.clear();
        for (const hashes of groups) for (const hash of hashes) allHashes.add(hash);
      }
      const sortedHashes = Array.from(allHashes).sort();
      const redisMap = new Map<string, TechnicalAnchor | null>();
      await Promise.all(
        sortedHashes.map(async (hash) => {
          redisMap.set(hash, await this.readRedisAnchor(userId, hash));
        }),
      );
      const placeholders = sortedHashes.map((_, i) => `$${i + 2}`).join(", ");
      await this.db.transaction(async (tx) => {
        const userResult = await tx.query<{ permission_mode: PermissionMode }>(
          "SELECT permission_mode FROM users WHERE id = $1 FOR UPDATE",
          [userId],
        );
        const mode = userResult.rows[0]?.permission_mode;
        if (!mode) return;
        const rowsResult = await tx.query<AnchorChatRow>(
          `SELECT jid_hash, is_group, permission, sync_anchor_enc
           FROM chats WHERE user_id = $1 AND jid_hash IN (${placeholders})
           ORDER BY jid_hash FOR UPDATE`,
          [userId, ...sortedHashes],
        );
        const rowsByHash = new Map(rowsResult.rows.map((row) => [row.jid_hash, row]));
        const pendingResult = await tx.query<PendingAnchorRow>(
          `SELECT chat_hash, anchor_enc
           FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash IN (${placeholders})
           ORDER BY chat_hash FOR UPDATE`,
          [userId, ...sortedHashes],
        );
        const pendingByHash = new Map(pendingResult.rows.map((row) => [row.chat_hash, row.anchor_enc]));
        for (const hashes of groups) {
          const rows = hashes.map((hash) => rowsByHash.get(hash)).filter((row): row is AnchorChatRow => Boolean(row));
          if (rows.length === 0) continue;
          const unreadable = rows.some(
            (row) => !canRead(mode, { jid: "", isGroup: row.is_group, permission: row.permission }),
          );
          if (unreadable) {
            await this.deletePendingRows(tx, userId, hashes);
            for (const hash of hashes) pendingByHash.delete(hash);
            continue;
          }
          const latest = this.newestAnchor([
            ...rows.map((row) => this.parsePersistedAnchor(row.sync_anchor_enc)),
            ...hashes.flatMap((hash) => {
              const enc = pendingByHash.get(hash);
              return enc ? [this.parsePersistedAnchor(enc)] : [];
            }),
            ...hashes.map((hash) => redisMap.get(hash)),
          ]);
          if (latest) {
            const encrypted = this.encodePersistedAnchor(latest);
            for (const row of rows) {
              if (this.sameAnchor(this.parsePersistedAnchor(row.sync_anchor_enc), latest)) continue;
              await tx.query(
                "UPDATE chats SET sync_anchor_enc = $3 WHERE user_id = $1 AND jid_hash = $2",
                [userId, row.jid_hash, encrypted],
              );
              row.sync_anchor_enc = encrypted;
            }
          }
          await this.deletePendingRows(tx, userId, hashes);
          for (const hash of hashes) pendingByHash.delete(hash);
        }
      });
    } catch {
      // Referência é auxiliar: uma falha nunca interrompe a operação principal.
    }
  }

  private async clearPersistedAnchorIfMatches(userId: string, chatHash: string, waId: string): Promise<boolean> {
    try {
      return await this.db.transaction(async (tx) => {
        const result = await tx.query<{ sync_anchor_enc: string | null }>(
          "SELECT sync_anchor_enc FROM chats WHERE user_id = $1 AND jid_hash = $2 FOR UPDATE",
          [userId, chatHash],
        );
        const row = result.rows[0];
        if (!row) return false;
        const persisted = this.parsePersistedAnchor(row.sync_anchor_enc);
        if (!persisted || persisted.waId !== waId) return false;
        await tx.query(
          "UPDATE chats SET sync_anchor_enc = NULL WHERE user_id = $1 AND jid_hash = $2 AND sync_anchor_enc IS NOT DISTINCT FROM $3",
          [userId, chatHash, row.sync_anchor_enc],
        );
        return true;
      });
    } catch {
      // Referência é auxiliar: uma falha nunca interrompe a ingestão.
      return false;
    }
  }

  private async clearPendingAnchorIfMatches(userId: string, chatHash: string, waId: string): Promise<boolean> {
    try {
      return await this.db.transaction(async (tx) => {
        const result = await tx.query<{ anchor_enc: string }>(
          "SELECT anchor_enc FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash = $2 FOR UPDATE",
          [userId, chatHash],
        );
        const row = result.rows[0];
        if (!row) return false;
        const pending = this.parsePersistedAnchor(row.anchor_enc);
        if (!pending || pending.waId !== waId) return false;
        await tx.query(
          "DELETE FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash = $2",
          [userId, chatHash],
        );
        return true;
      });
    } catch {
      // Referência é auxiliar: uma falha nunca interrompe a ingestão.
      return false;
    }
  }

  /** HMAC-SHA256 com chave do JID: chave de busca no Postgres, sem telefone em texto claro. */
  jidHash(jid: string): string {
    return keyedHash(this.key, "jid", jid);
  }

  phoneHash(phone: string): string {
    return keyedHash(this.key, "phone", phone);
  }

  /** Telefone da conta descriptografado em memória (para exibir mascarado 4+4). */
  accountPhone(account: AccountRow | null): string | null {
    if (!account?.phone_enc) return null;
    try {
      return decryptText(this.key, account.phone_enc);
    } catch {
      return null;
    }
  }

  /** Grava o telefone conectado (hash + criptografado) quando ainda não existe ou mudou. */
  async setAccountPhone(userId: string, phone: string): Promise<void> {
    const hash = this.phoneHash(phone);
    await this.db.query(
      "UPDATE wa_accounts SET phone_hash = $2, phone_enc = $3 WHERE user_id = $1 AND (phone_hash IS DISTINCT FROM $2 OR phone_enc IS NULL)",
      [userId, hash, encryptText(this.key, phone)],
    );
  }

  private toChat(row: ChatDbRow): ChatRow | null {
    try {
      return {
        user_id: row.user_id,
        jid: decryptText(this.key, row.jid_enc),
        name: row.name,
        is_group: row.is_group,
        permission: row.permission,
        last_message_at: row.last_message_at,
      };
    } catch {
      return null;
    }
  }

  async getUserByEmail(email: string): Promise<UserRow | null> {
    const result = await this.db.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email = $1`,
      [email],
    );
    return result.rows[0] ?? null;
  }

  async getUserByClerkId(clerkUserId: string): Promise<UserRow | null> {
    const result = await this.db.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE clerk_user_id = $1`,
      [clerkUserId],
    );
    return result.rows[0] ?? null;
  }

  async getUser(id: string): Promise<UserRow | null> {
    const result = await this.db.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async ensureUser(email: string): Promise<UserRow> {
    const existing = await this.getUserByEmail(email);
    if (existing) return existing;
    const id = randomId();
    await this.db.query(
      "INSERT INTO users (id, email, permission_mode, retention_hours) VALUES ($1, $2, 'except_blocked', $3)",
      [id, email, this.config.retentionDefaultHours],
    );
    return (await this.getUser(id))!;
  }

  async linkClerkUser(email: string, clerkUserId: string): Promise<UserRow> {
    const byClerk = await this.getUserByClerkId(clerkUserId);
    if (byClerk) return byClerk;
    const byEmail = await this.getUserByEmail(email);
    if (byEmail) {
      await this.db.query("UPDATE users SET clerk_user_id = $2 WHERE id = $1", [byEmail.id, clerkUserId]);
      return (await this.getUser(byEmail.id))!;
    }
    const id = randomId();
    await this.db.query(
      "INSERT INTO users (id, email, clerk_user_id, permission_mode, retention_hours) VALUES ($1, $2, $3, 'except_blocked', $4)",
      [id, email, clerkUserId, this.config.retentionDefaultHours],
    );
    return (await this.getUser(id))!;
  }

  async getAccount(userId: string): Promise<AccountRow | null> {
    const result = await this.db.query<AccountRow>("SELECT * FROM wa_accounts WHERE user_id = $1", [userId]);
    return result.rows[0] ?? null;
  }

  accountToken(account: AccountRow): string {
    return decryptText(this.key, account.wuzapi_token_enc);
  }

  // -------------------------------------------------------------------------
  // Aliases persistentes LID <-> telefone (chat_tag_aliases)
  // -------------------------------------------------------------------------

  private enqueueTagAliasPair(userId: string, lidJid: string, phoneJid: string): void {
    if (!userId || !lidJid || !phoneJid || lidJid === phoneJid) return;
    let pending = this.pendingTagAliases.get(userId);
    if (!pending) {
      pending = new Map();
      this.pendingTagAliases.set(userId, pending);
    }
    const key = `${lidJid}\u0000${phoneJid}`;
    if (!pending.has(key)) pending.set(key, { lidJid, phoneJid });
  }

  /** Descarta pares pendentes (usado no início e no fim do wipe). */
  discardPendingTagAliases(userId: string): void {
    this.pendingTagAliases.delete(userId);
  }

  /** Serializa mutações de tags da conta no processo (complementa os locks do banco). */
  private runTagWrite<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tagWriteQueues.get(userId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tagWriteQueues.set(userId, tail);
    return run.finally(() => {
      if (this.tagWriteQueues.get(userId) === tail) this.tagWriteQueues.delete(userId);
    });
  }

  /** Usado pelo wipe para serializar com escritas de tags em andamento. */
  withTagWriteLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    return this.runTagWrite(userId, fn);
  }

  /**
   * Persiste os pares LID <-> telefone pendentes da conta. Só grava pares em que
   * um dos lados já tem tags ou já tem alias persistido. Em falha, mantém a fila
   * e propaga o erro para leituras/webhook não trabalharem com visão inconsistente.
   */
  async flushPendingTagAliases(userId: string): Promise<void> {
    return this.runTagWrite(userId, async () => {
      const pending = this.pendingTagAliases.get(userId);
      if (!pending || pending.size === 0) return;
      const snapshot = [...pending.entries()];
      try {
        await this.db.transaction(async (tx) => {
          const userResult = await tx.query<{ id: string }>("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
          if (!userResult.rows[0]) return;
          const accountResult = await tx.query<{ user_id: string }>(
            "SELECT user_id FROM wa_accounts WHERE user_id = $1",
            [userId],
          );
          if (!accountResult.rows[0]) return;
          const pairHashes = new Set<string>();
          for (const [, pair] of snapshot) {
            pairHashes.add(this.jidHash(pair.lidJid));
            pairHashes.add(this.jidHash(pair.phoneJid));
          }
          const sortedHashes = [...pairHashes].filter(Boolean).sort();
          if (sortedHashes.length > 0) {
            const placeholders = sortedHashes.map((_, index) => `$${index + 2}`).join(", ");
            await tx.query(
              `SELECT jid_hash FROM chats WHERE user_id = $1 AND jid_hash IN (${placeholders})
               ORDER BY jid_hash FOR UPDATE`,
              [userId, ...sortedHashes],
            );
          }
          for (const [, pair] of snapshot) {
            const left = this.jidHash(pair.lidJid);
            const right = this.jidHash(pair.phoneJid);
            if (!left || !right || left === right) continue;
            const hasTags = await tx.query<{ found: number }>(
              "SELECT 1 AS found FROM chat_tags WHERE user_id = $1 AND jid_hash IN ($2, $3) LIMIT 1",
              [userId, left, right],
            );
            if (!hasTags.rows[0]) {
              const hasAlias = await tx.query<{ found: number }>(
                `SELECT 1 AS found FROM chat_tag_aliases
                 WHERE user_id = $1 AND (jid_hash IN ($2, $3) OR alias_jid_hash IN ($2, $3))
                 LIMIT 1`,
                [userId, left, right],
              );
              if (!hasAlias.rows[0]) continue;
            }
            await tx.query(
              `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash)
               VALUES ($1, $2, $3), ($1, $3, $2)
               ON CONFLICT (user_id, jid_hash, alias_jid_hash) DO NOTHING`,
              [userId, left, right],
            );
          }
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
      const current = this.pendingTagAliases.get(userId);
      if (current) {
        for (const [key] of snapshot) current.delete(key);
        if (current.size === 0) this.pendingTagAliases.delete(userId);
      }
    });
  }

  private async flushPendingTagAliasesQuietly(userId: string): Promise<void> {
    try {
      await this.flushPendingTagAliases(userId);
    } catch {
      // A fila fica preservada; a próxima leitura/escrita de tags tenta de novo e sinaliza.
    }
  }

  private addAdjacencyEdge(adjacency: Map<string, Set<string>>, a: string, b: string): void {
    if (!a || !b || a === b) return;
    let left = adjacency.get(a);
    if (!left) {
      left = new Set();
      adjacency.set(a, left);
    }
    left.add(b);
    let right = adjacency.get(b);
    if (!right) {
      right = new Set();
      adjacency.set(b, right);
    }
    right.add(a);
  }

  /**
   * Monta a adjacência e o fecho alcançável (até TAG_ALIAS_MAX_HOPS) a partir dos
   * seeds, expandindo apenas pelos vizinhos em chat_tag_aliases e por identity.aliasOf
   * dos JIDs conhecidos/decifrados dos hashes já alcançados.
   */
  private async collectTagGraphClosure(
    q: SqlQuerier,
    userId: string,
    seedHashes: string[],
    knownJidByHash?: Map<string, string>,
  ): Promise<{ adjacency: Map<string, Set<string>>; closure: string[] }> {
    const adjacency = new Map<string, Set<string>>();
    const aliasRows = await q.query<{ jid_hash: string; alias_jid_hash: string }>(
      "SELECT jid_hash, alias_jid_hash FROM chat_tag_aliases WHERE user_id = $1",
      [userId],
    );
    for (const row of aliasRows.rows) {
      this.addAdjacencyEdge(adjacency, row.jid_hash, row.alias_jid_hash);
    }
    const knownJid = new Map<string, string>();
    if (knownJidByHash) {
      for (const [hash, jid] of knownJidByHash) {
        if (jid) knownJid.set(hash, jid);
      }
    }
    const reached = new Set<string>();
    let layer: string[] = [];
    for (const seed of seedHashes) {
      if (reached.has(seed)) continue;
      reached.add(seed);
      layer.push(seed);
    }
    for (let depth = 0; depth < TAG_ALIAS_MAX_HOPS && layer.length > 0; depth += 1) {
      const needJid = layer.filter((hash) => !knownJid.has(hash)).sort();
      if (needJid.length > 0) {
        const placeholders = needJid.map((_, index) => `$${index + 2}`).join(", ");
        const chatRows = await q.query<{ jid_hash: string; jid_enc: string }>(
          `SELECT jid_hash, jid_enc FROM chats WHERE user_id = $1 AND jid_hash IN (${placeholders})`,
          [userId, ...needJid],
        );
        for (const row of chatRows.rows) {
          try {
            knownJid.set(row.jid_hash, decryptText(this.key, row.jid_enc));
          } catch {
            // JID ilegível: segue só com o hash.
          }
        }
      }
      const next = new Set<string>();
      const addReached = (hash: string): void => {
        if (!hash || reached.has(hash)) return;
        reached.add(hash);
        next.add(hash);
      };
      for (const hash of layer) {
        const jid = knownJid.get(hash);
        if (jid) {
          const alias = normalizeChatJid(this.identity.aliasOf(userId, jid) ?? "");
          if (alias) {
            const aliasHash = this.jidHash(alias);
            if (aliasHash && aliasHash !== hash) {
              this.addAdjacencyEdge(adjacency, hash, aliasHash);
              addReached(aliasHash);
            }
          }
        }
        for (const neighbor of adjacency.get(hash) ?? []) addReached(neighbor);
      }
      layer = [...next].sort();
    }
    for (const seed of seedHashes) {
      if (!adjacency.has(seed)) adjacency.set(seed, new Set());
    }
    return { adjacency, closure: [...reached].sort() };
  }

  private tagRelatedFor(adjacency: Map<string, Set<string>>, seed: string): string[] {
    const seen = new Set<string>([seed]);
    const queue: Array<{ hash: string; depth: number }> = [{ hash: seed, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= TAG_ALIAS_MAX_HOPS) continue;
      for (const next of adjacency.get(current.hash) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push({ hash: next, depth: current.depth + 1 });
      }
    }
    return [...seen].sort();
  }

  /**
   * Carrega o grafo de aliases (persistentes + em memória) para os hashes pedidos
   * e trava somente as linhas de chats do fecho alcançável, em ordem de jid_hash.
   */
  private async lockTagGraph(
    q: SqlQuerier,
    userId: string,
    seedHashes: string[],
    jidBySeedHash: Map<string, string>,
  ): Promise<{ rows: Map<string, TagGraphChatRow>; relatedFor: (seed: string) => string[] }> {
    const { adjacency, closure } = await this.collectTagGraphClosure(q, userId, seedHashes, jidBySeedHash);
    const rows = new Map<string, TagGraphChatRow>();
    if (closure.length > 0) {
      const placeholders = closure.map((_, index) => `$${index + 2}`).join(", ");
      const chatRows = await q.query<TagGraphChatRow>(
        `SELECT jid_hash, jid_enc, is_group, permission
         FROM chats WHERE user_id = $1 AND jid_hash IN (${placeholders})
         ORDER BY jid_hash FOR UPDATE`,
        [userId, ...closure],
      );
      for (const row of chatRows.rows) rows.set(row.jid_hash, row);
    }
    return { rows, relatedFor: (seed) => this.tagRelatedFor(adjacency, seed) };
  }

  private async buildTagAliasGraph(
    q: SqlQuerier,
    userId: string,
    seedHashes: string[],
  ): Promise<Map<string, string[]>> {
    const { adjacency } = await this.collectTagGraphClosure(q, userId, seedHashes);
    const result = new Map<string, string[]>();
    for (const seed of seedHashes) {
      result.set(seed, this.tagRelatedFor(adjacency, seed));
    }
    return result;
  }

  private async lockUserAndAccount(
    tx: DbTransaction,
    userId: string,
    origin?: TagOrigin,
  ): Promise<{ permission_mode: PermissionMode; assistant_tags_enabled: boolean }> {
    const userResult = await tx.query<{ permission_mode: PermissionMode; assistant_tags_enabled: boolean }>(
      "SELECT permission_mode, assistant_tags_enabled FROM users WHERE id = $1 FOR UPDATE",
      [userId],
    );
    const user = userResult.rows[0];
    if (!user) throw new TagError("disconnected", TAG_ERROR_DISCONNECTED, 400);
    const account = await tx.query<{ user_id: string }>(
      "SELECT user_id FROM wa_accounts WHERE user_id = $1",
      [userId],
    );
    if (!account.rows[0]) throw new TagError("disconnected", TAG_ERROR_DISCONNECTED, 400);
    if (origin === "assistant" && user.assistant_tags_enabled === false) {
      throw new TagError("assistant_disabled", TAG_ERROR_ASSISTANT_DISABLED, 403);
    }
    return user;
  }

  private async recordAssistantTagActivity(
    tx: DbTransaction,
    userId: string,
    action: TagActivityAction,
    changedCount: number,
    clientName: string | null,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO assistant_tag_activity (user_id, action, changed_count, client_name, changed_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         action = EXCLUDED.action,
         changed_count = EXCLUDED.changed_count,
         client_name = EXCLUDED.client_name,
         changed_at = NOW()`,
      [userId, action, Math.max(0, Math.trunc(changedCount)), clientName],
    );
  }

  private async findTagForUpdate(
    tx: DbTransaction,
    userId: string,
    input: Record<string, unknown>,
  ): Promise<TagRecord> {
    const identifier = validateTagIdentifier(input);
    const result = identifier.tagId
      ? await tx.query<TagRecord>(
          `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1 AND id = $2 FOR UPDATE`,
          [userId, identifier.tagId],
        )
      : await tx.query<TagRecord>(
          `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1 AND name_normalized = $2 FOR UPDATE`,
          [userId, tagNameNormalized(identifier.name!)],
        );
    const tag = result.rows[0];
    if (!tag) throw new TagError("not_found", TAG_ERROR_NOT_FOUND, 404);
    return tag;
  }

  private async persistKnownPairsForChat(tx: DbTransaction, userId: string, jid: string): Promise<void> {
    const related = this.relatedChatJids(userId, jid);
    const seen = new Set<string>();
    for (const candidate of related) {
      const alias = this.identity.aliasOf(userId, candidate);
      if (!alias) continue;
      const first = normalizeChatJid(candidate);
      const second = normalizeChatJid(alias);
      if (!first || !second || first === second) continue;
      const pairKey = first < second ? `${first}\u0000${second}` : `${second}\u0000${first}`;
      if (seen.has(pairKey)) continue;
      seen.add(pairKey);
      const left = this.jidHash(first);
      const right = this.jidHash(second);
      if (!left || !right || left === right) continue;
      await tx.query(
        `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash)
         VALUES ($1, $2, $3), ($1, $3, $2)
         ON CONFLICT (user_id, jid_hash, alias_jid_hash) DO NOTHING`,
        [userId, left, right],
      );
    }
  }

  // -------------------------------------------------------------------------
  // CRUD de tags
  // -------------------------------------------------------------------------

  async listTags(userId: string): Promise<TagRecord[]> {
    await this.flushPendingTagAliases(userId);
    const result = await this.db.query<TagRecord>(
      `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1 ORDER BY name_normalized ASC, id ASC`,
      [userId],
    );
    return result.rows;
  }

  async createTag(
    userId: string,
    input: CreateTagInput | string,
    extra?: unknown,
  ): Promise<CreateTagResult> {
    let parsed: CreateTagInput;
    if (typeof input === "string") {
      if (typeof extra === "string") parsed = { name: input, color: extra };
      else if (extra && typeof extra === "object" && !Array.isArray(extra)) {
        parsed = { name: input, ...(extra as Omit<CreateTagInput, "name">) };
      } else parsed = { name: input };
    } else if (input && typeof input === "object" && !Array.isArray(input)) {
      parsed = input;
    } else {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    const validated = validateTagName(parsed.name);
    const color = parseTagColorInput(parsed.color);
    const colorInformed =
      parsed.color !== undefined && parsed.color !== null && parsed.color !== "";
    const origin = normalizeTagOrigin(parsed.origin ?? parsed.createdBy);
    const clientName = origin === "assistant" ? sanitizeTagClientName(parsed.clientName) : null;
    const idempotent = parsed.idempotent === true;
    await this.flushPendingTagAliases(userId);
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.lockUserAndAccount(tx, userId, origin);
          const existingResult = await tx.query<TagRecord>(
            `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1 AND name_normalized = $2`,
            [userId, validated.name_normalized],
          );
          const existing = existingResult.rows[0];
          if (existing) {
            if (!idempotent) throw new TagError("duplicate", TAG_ERROR_DUPLICATE, 400);
            const colorMismatch =
              colorInformed &&
              (existing.color_key !== color.color_key ||
                (existing.color_hex ?? null) !== (color.color_hex ?? null));
            return { tag: existing, created: false, colorMismatch };
          }
          const countResult = await tx.query<{ n: string | number }>(
            "SELECT COUNT(*) AS n FROM tags WHERE user_id = $1",
            [userId],
          );
          if (Number(countResult.rows[0]?.n ?? 0) >= TAG_MAX_PER_USER) {
            throw new TagError("limit_reached", TAG_ERROR_LIMIT_REACHED, 400);
          }
          const inserted = await tx.query<TagRecord>(
            `INSERT INTO tags (id, user_id, name, name_normalized, color_key, color_hex, created_by, created_by_client_name, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7)
             RETURNING ${TAG_COLUMNS}`,
            [
              randomId(),
              userId,
              validated.name,
              validated.name_normalized,
              color.color_key,
              color.color_hex,
              origin,
              clientName,
            ],
          );
          const tag = inserted.rows[0]!;
          if (origin === "assistant") {
            await this.recordAssistantTagActivity(tx, userId, "create", 1, clientName);
          }
          return { tag, created: true, colorMismatch: false };
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  async updateTag(
    userId: string,
    input: UpdateTagInput,
  ): Promise<{ tag: TagRecord; changed: boolean }> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    const validatedName = validateTagName(input.name);
    const validatedColor = validateTagColor(input.color);
    const origin = normalizeTagOrigin(input.origin);
    const clientName = origin === "assistant" ? sanitizeTagClientName(input.clientName) : null;
    const rawTagId = input.tagId ?? input.tag_id;
    const tagId = typeof rawTagId === "string" ? rawTagId.trim() : "";
    if (!tagId) throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    await this.flushPendingTagAliases(userId);
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.lockUserAndAccount(tx, userId, origin);
          const existingResult = await tx.query<TagRecord>(
            `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1 AND id = $2 FOR UPDATE`,
            [userId, tagId],
          );
          const existing = existingResult.rows[0];
          if (!existing) throw new TagError("not_found", TAG_ERROR_NOT_FOUND, 404);
          const conflict = await tx.query<{ id: string }>(
            "SELECT id FROM tags WHERE user_id = $1 AND name_normalized = $2 AND id <> $3",
            [userId, validatedName.name_normalized, existing.id],
          );
          if (conflict.rows[0]) throw new TagError("duplicate", TAG_ERROR_DUPLICATE, 400);
          const nameChanged =
            existing.name !== validatedName.name ||
            existing.name_normalized !== validatedName.name_normalized;
          const colorChanged =
            existing.color_key !== validatedColor.color_key ||
            (existing.color_hex ?? null) !== (validatedColor.color_hex ?? null);
          const changed = nameChanged || colorChanged;
          const updated = await tx.query<TagRecord>(
            `UPDATE tags
             SET name = $3, name_normalized = $4, color_key = $5, color_hex = $6,
                 updated_by = $7, updated_at = NOW()
             WHERE user_id = $1 AND id = $2
             RETURNING ${TAG_COLUMNS}`,
            [
              userId,
              existing.id,
              validatedName.name,
              validatedName.name_normalized,
              validatedColor.color_key,
              validatedColor.color_hex,
              origin,
            ],
          );
          if (origin === "assistant" && changed) {
            await this.recordAssistantTagActivity(
              tx,
              userId,
              nameChanged ? "rename" : "recolor",
              1,
              clientName,
            );
          }
          return { tag: updated.rows[0]!, changed };
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  async renameTag(
    userId: string,
    input: RenameTagInput | string,
    extra?: unknown,
  ): Promise<{ tag: TagRecord; changed: boolean }> {
    let parsed: RenameTagInput;
    if (typeof input === "string") {
      if (typeof extra === "string") parsed = { tagId: input, newName: extra };
      else if (extra && typeof extra === "object" && !Array.isArray(extra)) {
        parsed = { tagId: input, ...(extra as Omit<RenameTagInput, "tagId">) };
      } else parsed = { tagId: input };
    } else if (input && typeof input === "object" && !Array.isArray(input)) {
      parsed = input;
    } else {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    const newName = validateTagName(parsed.newName ?? parsed.new_name);
    const origin = normalizeTagOrigin(parsed.origin);
    const clientName = origin === "assistant" ? sanitizeTagClientName(parsed.clientName) : null;
    await this.flushPendingTagAliases(userId);
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.lockUserAndAccount(tx, userId, origin);
          const tag = await this.findTagForUpdate(tx, userId, {
            tagId: parsed.tagId,
            tag_id: parsed.tag_id,
            name: parsed.name,
          });
          const conflict = await tx.query<{ id: string }>(
            "SELECT id FROM tags WHERE user_id = $1 AND name_normalized = $2 AND id <> $3",
            [userId, newName.name_normalized, tag.id],
          );
          if (conflict.rows[0]) throw new TagError("duplicate", TAG_ERROR_DUPLICATE, 400);
          const changed = tag.name !== newName.name || tag.name_normalized !== newName.name_normalized;
          if (!changed) return { tag, changed: false };
          const updated = await tx.query<TagRecord>(
            `UPDATE tags SET name = $3, name_normalized = $4, updated_by = $5, updated_at = NOW()
             WHERE user_id = $1 AND id = $2
             RETURNING ${TAG_COLUMNS}`,
            [userId, tag.id, newName.name, newName.name_normalized, origin],
          );
          if (origin === "assistant") {
            await this.recordAssistantTagActivity(tx, userId, "rename", 1, clientName);
          }
          return { tag: updated.rows[0]!, changed: true };
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  async recolorTag(
    userId: string,
    input: RecolorTagInput | string,
    extra?: unknown,
  ): Promise<{ tag: TagRecord; changed: boolean }> {
    let parsed: RecolorTagInput;
    if (typeof input === "string") {
      if (typeof extra === "string") parsed = { tagId: input, color: extra };
      else if (extra && typeof extra === "object" && !Array.isArray(extra)) {
        parsed = { tagId: input, ...(extra as Omit<RecolorTagInput, "tagId">) };
      } else parsed = { tagId: input };
    } else if (input && typeof input === "object" && !Array.isArray(input)) {
      parsed = input;
    } else {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    if (parsed.color === undefined || parsed.color === null || parsed.color === "") {
      throw new TagError("color_invalid", "Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.", 400);
    }
    const color = validateTagColor(parsed.color);
    const origin = normalizeTagOrigin(parsed.origin);
    const clientName = origin === "assistant" ? sanitizeTagClientName(parsed.clientName) : null;
    await this.flushPendingTagAliases(userId);
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.lockUserAndAccount(tx, userId, origin);
          const tag = await this.findTagForUpdate(tx, userId, {
            tagId: parsed.tagId,
            tag_id: parsed.tag_id,
            name: parsed.name,
          });
          const changed =
            tag.color_key !== color.color_key || (tag.color_hex ?? null) !== (color.color_hex ?? null);
          if (!changed) return { tag, changed: false };
          const updated = await tx.query<TagRecord>(
            `UPDATE tags SET color_key = $3, color_hex = $4, updated_by = $5, updated_at = NOW()
             WHERE user_id = $1 AND id = $2
             RETURNING ${TAG_COLUMNS}`,
            [userId, tag.id, color.color_key, color.color_hex, origin],
          );
          if (origin === "assistant") {
            await this.recordAssistantTagActivity(tx, userId, "recolor", 1, clientName);
          }
          return { tag: updated.rows[0]!, changed: true };
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  async deleteTag(
    userId: string,
    input: DeleteTagInput | string,
    extra?: unknown,
  ): Promise<DeleteTagResult> {
    let parsed: DeleteTagInput;
    if (typeof input === "string") {
      if (extra && typeof extra === "object" && !Array.isArray(extra)) {
        parsed = { tagId: input, ...(extra as Omit<DeleteTagInput, "tagId">) };
      } else parsed = { tagId: input };
    } else if (input && typeof input === "object" && !Array.isArray(input)) {
      parsed = input;
    } else {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    const origin = normalizeTagOrigin(parsed.origin);
    const clientName = origin === "assistant" ? sanitizeTagClientName(parsed.clientName) : null;
    await this.flushPendingTagAliases(userId);
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.lockUserAndAccount(tx, userId, origin);
          const tag = await this.findTagForUpdate(tx, userId, {
            tagId: parsed.tagId,
            tag_id: parsed.tag_id,
            name: parsed.name,
          });
          const used = await tx.query<{ tag_id: string }>(
            "SELECT tag_id FROM outbound_webhook_tags WHERE user_id = $1 AND tag_id = $2",
            [userId, tag.id],
          );
          if (used.rows[0]) {
            throw new TagError("webhook_filter_delete", TAG_ERROR_WEBHOOK_FILTER_DELETE, 400);
          }
          const links = await tx.query<{ n: string | number }>(
            "SELECT COUNT(*) AS n FROM chat_tags WHERE user_id = $1 AND tag_id = $2",
            [userId, tag.id],
          );
          const affectedChats = Number(links.rows[0]?.n ?? 0);
          await tx.query("DELETE FROM tags WHERE user_id = $1 AND id = $2", [userId, tag.id]);
          if (origin === "assistant") {
            await this.recordAssistantTagActivity(tx, userId, "delete", 1, clientName);
          }
          return { tag, deleted: true as const, affectedChats };
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  async getAssistantTagsEnabled(userId: string): Promise<boolean> {
    const result = await this.db.query<{ assistant_tags_enabled: boolean }>(
      "SELECT assistant_tags_enabled FROM users WHERE id = $1",
      [userId],
    );
    return result.rows[0]?.assistant_tags_enabled !== false;
  }

  async setAssistantTagsEnabled(userId: string, enabled: boolean): Promise<boolean> {
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          await this.lockUserAndAccount(tx, userId);
          await tx.query("UPDATE users SET assistant_tags_enabled = $2 WHERE id = $1", [userId, enabled === true]);
          return enabled === true;
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  async getAssistantTagActivity(userId: string): Promise<AssistantTagActivityRecord | null> {
    await this.flushPendingTagAliases(userId);
    const result = await this.db.query<AssistantTagActivityRecord>(
      `SELECT user_id, action, changed_count, client_name, changed_at
       FROM assistant_tag_activity WHERE user_id = $1`,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  // -------------------------------------------------------------------------
  // Vínculos conversa <-> tag
  // -------------------------------------------------------------------------

  async assignChatTags(
    userId: string,
    input: AssignChatTagsInput | string[],
    extra?: Omit<AssignChatTagsInput, "chatJids">,
  ): Promise<AssignChatTagsResult> {
    const parsed: AssignChatTagsInput = Array.isArray(input)
      ? { ...(extra ?? {}), chatJids: input }
      : input && typeof input === "object"
        ? input
        : {};
    const origin = normalizeTagOrigin(parsed.origin);
    const clientName = origin === "assistant" ? sanitizeTagClientName(parsed.clientName) : null;

    const rawJids = parsed.chatJids ?? parsed.jids ?? parsed.chats ?? [];
    const rawHashes = parsed.chatHashes ?? parsed.jidHashes ?? parsed.hashes ?? [];
    if (!Array.isArray(rawJids) || !Array.isArray(rawHashes)) {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    const totalTargets = rawJids.length + rawHashes.length;
    if (totalTargets === 0) throw new TagError("no_chats", TAG_ERROR_NO_CHATS, 400);
    const limit = origin === "assistant" ? TAG_BULK_MCP_MAX : TAG_BULK_PANEL_MAX;
    if (totalTargets > limit) {
      throw new TagError(
        origin === "assistant" ? "too_many_mcp" : "too_many_panel",
        origin === "assistant" ? TAG_ERROR_TOO_MANY_MCP : TAG_ERROR_TOO_MANY_PANEL,
        400,
      );
    }
    const normalizeTagList = (value: unknown): string[] => {
      if (value === undefined || value === null) return [];
      if (!Array.isArray(value)) throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      const list: string[] = [];
      for (const item of value) {
        if (typeof item !== "string" || !item.trim()) {
          throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
        }
        list.push(item.trim());
      }
      return list;
    };
    const rawAdd = normalizeTagList(parsed.add);
    const rawRemove = normalizeTagList(parsed.remove);
    if (origin === "assistant" && (rawAdd.length > TAG_FILTER_MAX || rawRemove.length > TAG_MAX_PER_USER)) {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    if (rawAdd.length === 0 && rawRemove.length === 0) {
      throw new TagError("no_tags", TAG_ERROR_NO_TAGS, 400);
    }

    const seedHashes: string[] = [];
    const jidBySeedHash = new Map<string, string>();
    const addSeed = (hash: string, jid?: string): void => {
      if (!seedHashes.includes(hash)) seedHashes.push(hash);
      if (jid && !jidBySeedHash.has(hash)) jidBySeedHash.set(hash, jid);
    };
    for (const item of rawJids) {
      if (typeof item !== "string" || !item.trim()) {
        throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      }
      const jid = normalizeChatJid(item.trim());
      if (!jid) throw new TagError("chat_invalid", TAG_ERROR_CHAT_INVALID, 404);
      addSeed(this.jidHash(jid), jid);
    }
    for (const item of rawHashes) {
      if (typeof item !== "string" || !item.trim()) {
        throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      }
      addSeed(item.trim());
    }

    await this.flushPendingTagAliases(userId);
    return this.runTagWrite(userId, async () => {
      try {
        return await this.db.transaction(async (tx) => {
          const user = await this.lockUserAndAccount(tx, userId, origin);
          const mode = user.permission_mode;
          const allTagRows = await tx.query<TagRecord>(
            `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1`,
            [userId],
          );
          const byId = new Map(allTagRows.rows.map((tag) => [tag.id, tag]));
          const byName = new Map(allTagRows.rows.map((tag) => [tag.name_normalized, tag]));
          const resolveTag = (raw: string): TagRecord => {
            const direct = byId.get(raw);
            if (direct) return direct;
            let normalized: string;
            try {
              normalized = tagNameNormalized(normalizeTagName(raw));
            } catch {
              normalized = tagNameNormalized(raw);
            }
            const named = byName.get(normalized);
            if (!named) throw new TagError("not_found", TAG_ERROR_NOT_FOUND, 404);
            return named;
          };
          const addIds: string[] = [];
          for (const raw of rawAdd) {
            const tag = resolveTag(raw);
            if (!addIds.includes(tag.id)) addIds.push(tag.id);
          }
          const removeIds: string[] = [];
          for (const raw of rawRemove) {
            const tag = resolveTag(raw);
            if (!removeIds.includes(tag.id)) removeIds.push(tag.id);
          }
          if (addIds.some((id) => removeIds.includes(id))) {
            throw new TagError("add_remove_overlap", TAG_ERROR_ADD_REMOVE_OVERLAP, 400);
          }

          let protectedTagIds = new Set<string>();
          if (origin === "assistant") {
            const hook = await tx.query<{ allow_assistant_tag_changes: boolean }>(
              "SELECT allow_assistant_tag_changes FROM outbound_webhooks WHERE user_id = $1",
              [userId],
            );
            const allowed = hook.rows[0]?.allow_assistant_tag_changes === true;
            if (!allowed) {
              const filtered = await tx.query<{ tag_id: string }>(
                "SELECT tag_id FROM outbound_webhook_tags WHERE user_id = $1",
                [userId],
              );
              protectedTagIds = new Set(filtered.rows.map((row) => row.tag_id));
            }
          }

          const graph = await this.lockTagGraph(tx, userId, seedHashes, jidBySeedHash);
          const relatedBySeed = new Map<string, string[]>();
          const chatJidByHash = new Map<string, string>();
          for (const [hash, row] of graph.rows) {
            try {
              chatJidByHash.set(hash, decryptText(this.key, row.jid_enc));
            } catch {
              // JID ilegível: mantém só o hash.
            }
          }
          for (const seed of seedHashes) {
            const related = graph.relatedFor(seed);
            relatedBySeed.set(seed, related);
            const targetRow = graph.rows.get(seed);
            if (!targetRow) throw new TagError("chat_invalid", TAG_ERROR_CHAT_INVALID, 404);
            const targetJid = chatJidByHash.get(seed) ?? jidBySeedHash.get(seed);
            if (!targetJid || isBroadcastJid(targetJid)) {
              throw new TagError("chat_invalid", TAG_ERROR_CHAT_INVALID, 404);
            }
            if (origin === "assistant") {
              for (const hash of related) {
                const row = graph.rows.get(hash);
                if (!row) continue;
                const jid = chatJidByHash.get(hash) ?? "";
                if (!canRead(mode, { jid, isGroup: row.is_group, permission: row.permission })) {
                  throw new TagError("chat_invalid", TAG_ERROR_CHAT_INVALID, 404);
                }
              }
            }
          }

          const dedupedSeeds: string[] = [];
          const parent = new Map<string, string>();
          for (const seed of seedHashes) parent.set(seed, seed);
          const findSeed = (seed: string): string => {
            let root = seed;
            while (parent.get(root) !== root) root = parent.get(root)!;
            let current = seed;
            while (parent.get(current) !== current) {
              const next = parent.get(current)!;
              parent.set(current, root);
              current = next;
            }
            return root;
          };
          const unionSeeds = (a: string, b: string): void => {
            const rootA = findSeed(a);
            const rootB = findSeed(b);
            if (rootA !== rootB) parent.set(rootB, rootA);
          };
          const seedByRelatedHash = new Map<string, string>();
          for (const seed of seedHashes) {
            for (const hash of relatedBySeed.get(seed) ?? [seed]) {
              const owner = seedByRelatedHash.get(hash);
              if (owner) unionSeeds(owner, seed);
              else seedByRelatedHash.set(hash, seed);
            }
          }
          const seenSeedRoots = new Set<string>();
          for (const seed of seedHashes) {
            const root = findSeed(seed);
            if (seenSeedRoots.has(root)) continue;
            seenSeedRoots.add(root);
            dedupedSeeds.push(seed);
          }

          const allRelatedHashes = Array.from(
            new Set([...relatedBySeed.values()].flat()),
          ).sort();
          const placeholderHashes = allRelatedHashes.map((_, index) => `$${index + 2}`).join(", ");
          const existingLinks = await tx.query<{ jid_hash: string; tag_id: string }>(
            `SELECT jid_hash, tag_id FROM chat_tags
             WHERE user_id = $1 AND jid_hash IN (${placeholderHashes})`,
            [userId, ...allRelatedHashes],
          );
          const linksByHash = new Map<string, Set<string>>();
          for (const hash of allRelatedHashes) linksByHash.set(hash, new Set());
          for (const row of existingLinks.rows) {
            let set = linksByHash.get(row.jid_hash);
            if (!set) {
              set = new Set();
              linksByHash.set(row.jid_hash, set);
            }
            set.add(row.tag_id);
          }

          const plannedInserts = new Map<string, { jidHash: string; tagId: string }>();
          const plannedDeletes = new Map<string, { jidHash: string; tagId: string }>();
          let updated = 0;
          let unchanged = 0;
          let sawAdded = false;
          let sawRemoved = false;

          for (const seed of dedupedSeeds) {
            const related = relatedBySeed.get(seed) ?? [seed];
            const initialTags = new Set<string>();
            for (const hash of related) {
              for (const tagId of linksByHash.get(hash) ?? []) initialTags.add(tagId);
            }
            const initialSize = initialTags.size;
            let targetAdded = false;
            let targetRemoved = false;

            for (const tagId of removeIds) {
              let removedAny = false;
              for (const hash of related) {
                const set = linksByHash.get(hash);
                if (!set?.has(tagId)) continue;
                set.delete(tagId);
                plannedDeletes.set(`${hash}\u0000${tagId}`, { jidHash: hash, tagId });
                removedAny = true;
              }
              if (removedAny) {
                if (origin === "assistant" && protectedTagIds.has(tagId)) {
                  throw new TagError("webhook_filter_link", TAG_ERROR_WEBHOOK_FILTER_LINK, 400);
                }
                targetRemoved = true;
              }
            }

            for (const tagId of addIds) {
              let present = false;
              for (const hash of related) {
                if (linksByHash.get(hash)?.has(tagId)) {
                  present = true;
                  break;
                }
              }
              if (present) continue;
              if (origin === "assistant" && protectedTagIds.has(tagId)) {
                throw new TagError("webhook_filter_link", TAG_ERROR_WEBHOOK_FILTER_LINK, 400);
              }
              const key = `${seed}\u0000${tagId}`;
              plannedInserts.set(key, { jidHash: seed, tagId });
              let set = linksByHash.get(seed);
              if (!set) {
                set = new Set();
                linksByHash.set(seed, set);
              }
              set.add(tagId);
              targetAdded = true;
            }

            const finalTags = new Set<string>();
            for (const hash of related) {
              for (const tagId of linksByHash.get(hash) ?? []) finalTags.add(tagId);
            }
            if (finalTags.size > initialSize && finalTags.size > TAG_MAX_PER_CHAT) {
              throw new TagError("chat_limit", TAG_ERROR_CHAT_LIMIT, 400);
            }
            if (targetAdded || targetRemoved) {
              updated += 1;
              sawAdded = sawAdded || targetAdded;
              sawRemoved = sawRemoved || targetRemoved;
            } else {
              unchanged += 1;
            }
          }

          let removedLinks = 0;
          for (const operation of plannedDeletes.values()) {
            const deleted = await tx.query<{ tag_id: string }>(
              `DELETE FROM chat_tags WHERE user_id = $1 AND jid_hash = $2 AND tag_id = $3
               RETURNING tag_id`,
              [userId, operation.jidHash, operation.tagId],
            );
            removedLinks += deleted.rows.length;
          }
          let addedLinks = 0;
          for (const operation of plannedInserts.values()) {
            const inserted = await tx.query<{ tag_id: string }>(
              `INSERT INTO chat_tags (user_id, jid_hash, tag_id, created_by, created_by_client_name)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (user_id, jid_hash, tag_id) DO NOTHING
               RETURNING tag_id`,
              [userId, operation.jidHash, operation.tagId, origin, clientName],
            );
            addedLinks += inserted.rows.length;
          }

          for (const seed of dedupedSeeds) {
            const related = relatedBySeed.get(seed) ?? [seed];
            const hasAnyTag = related.some((hash) => (linksByHash.get(hash)?.size ?? 0) > 0);
            if (!hasAnyTag) continue;
            const jid = jidBySeedHash.get(seed) ?? chatJidByHash.get(seed);
            if (jid) await this.persistKnownPairsForChat(tx, userId, jid);
          }

          let action: TagActivityAction | null = null;
          if (origin === "assistant" && updated > 0) {
            action = sawAdded && sawRemoved ? "update_links" : sawAdded ? "assign" : "remove";
            await this.recordAssistantTagActivity(tx, userId, action, updated, clientName);
          }
          return {
            updated,
            unchanged,
            addedLinks,
            removedLinks,
            added_links: addedLinks,
            removed_links: removedLinks,
            action,
          };
        });
      } catch (error) {
        if (error instanceof TagError) throw error;
        throw new TagError("internal", TAG_ERROR_INTERNAL, 500);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Leitura em lote e filtro por tags
  // -------------------------------------------------------------------------

  async listChatTagsByHashes(userId: string, hashes: string[]): Promise<Map<string, TagRecord[]>> {
    await this.flushPendingTagAliases(userId);
    const requested = Array.from(new Set(hashes.filter((hash) => typeof hash === "string" && hash))).sort();
    const result = new Map<string, TagRecord[]>();
    for (const hash of requested) result.set(hash, []);
    if (requested.length === 0) return result;
    const relatedByHash = await this.buildTagAliasGraph(this.db, userId, requested);
    const allHashes = Array.from(new Set([...relatedByHash.values()].flat())).sort();
    const placeholders = allHashes.map((_, index) => `$${index + 2}`).join(", ");
    const rows = await this.db.query<
      TagRecord & {
        chat_hash: string;
      }
    >(
      `SELECT ct.jid_hash AS chat_hash,
              t.id, t.user_id, t.name, t.name_normalized, t.color_key, t.color_hex,
              t.created_by, t.created_by_client_name, t.updated_by, t.created_at, t.updated_at
       FROM chat_tags ct
       JOIN tags t ON t.user_id = ct.user_id AND t.id = ct.tag_id
       WHERE ct.user_id = $1 AND ct.jid_hash IN (${placeholders})
       ORDER BY t.name_normalized ASC, t.id ASC`,
      [userId, ...allHashes],
    );
    const tagsByHash = new Map<string, TagRecord[]>();
    for (const row of rows.rows) {
      const { chat_hash: chatHash, ...tag } = row;
      const list = tagsByHash.get(chatHash) ?? [];
      list.push(tag);
      tagsByHash.set(chatHash, list);
    }
    for (const hash of requested) {
      const byId = new Map<string, TagRecord>();
      for (const related of relatedByHash.get(hash) ?? [hash]) {
        for (const tag of tagsByHash.get(related) ?? []) byId.set(tag.id, tag);
      }
      result.set(
        hash,
        [...byId.values()].sort((a, b) =>
          a.name_normalized < b.name_normalized
            ? -1
            : a.name_normalized > b.name_normalized
              ? 1
              : a.id < b.id
                ? -1
                : a.id > b.id
                  ? 1
                  : 0,
        ),
      );
    }
    return result;
  }

  async getChatTagsByHashes(userId: string, hashes: string[]): Promise<Map<string, TagRecord[]>> {
    return this.listChatTagsByHashes(userId, hashes);
  }

  async getTagsForChatHashes(userId: string, hashes: string[]): Promise<Map<string, TagRecord[]>> {
    return this.listChatTagsByHashes(userId, hashes);
  }

  async listChatTagsForHashes(userId: string, hashes: string[]): Promise<Map<string, TagRecord[]>> {
    return this.listChatTagsByHashes(userId, hashes);
  }

  async getChatTags(userId: string, jid: string): Promise<TagRecord[]> {
    const hash = this.jidHash(jid);
    const map = await this.listChatTagsByHashes(userId, [hash]);
    return map.get(hash) ?? [];
  }

  /**
   * Filtra hashes de conversas por tags (interseção any/all). Aceita ids ou nomes
   * de tags; nomes desconhecidos não criam tags e simplesmente não casam.
   */
  async filterChatHashesByTags(
    userId: string,
    hashes: string[],
    tags: string[],
    match: TagsMatchMode = "any",
  ): Promise<string[]> {
    await this.flushPendingTagAliases(userId);
    const requested = Array.from(new Set(hashes.filter((hash) => typeof hash === "string" && hash)));
    if (requested.length === 0 || !Array.isArray(tags) || tags.length === 0) return [];
    const allTags = await this.db.query<TagRecord>(
      `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1`,
      [userId],
    );
    const byId = new Map(allTags.rows.map((tag) => [tag.id, tag]));
    const byName = new Map(allTags.rows.map((tag) => [tag.name_normalized, tag]));
    const resolvedIds: string[] = [];
    let unknown = false;
    for (const raw of tags) {
      if (typeof raw !== "string" || !raw.trim()) {
        unknown = true;
        continue;
      }
      const value = raw.trim();
      let found = byId.get(value);
      if (!found) {
        let normalized: string;
        try {
          normalized = tagNameNormalized(normalizeTagName(value));
        } catch {
          normalized = tagNameNormalized(value);
        }
        found = byName.get(normalized);
      }
      if (!found) {
        unknown = true;
        continue;
      }
      if (!resolvedIds.includes(found.id)) resolvedIds.push(found.id);
    }
    if (resolvedIds.length === 0) return [];
    const tagMap = await this.listChatTagsByHashes(userId, requested);
    const mode = match === "all" ? "all" : "any";
    return requested.filter((hash) => {
      const present = new Set((tagMap.get(hash) ?? []).map((tag) => tag.id));
      if (mode === "all") return !unknown && resolvedIds.every((id) => present.has(id));
      return resolvedIds.some((id) => present.has(id));
    });
  }

  /**
   * Carrega os chips de tags (com cores validadas e origem do vínculo) para
   * vários hashes em lote, seguindo a união de aliases persistentes + memória.
   */
  async listChatTagsDetailedByHashes(userId: string, hashes: string[]): Promise<Map<string, ChatPageTag[]>> {
    await this.flushPendingTagAliases(userId);
    const requested = Array.from(new Set(hashes.filter((hash) => typeof hash === "string" && hash))).sort();
    const result = new Map<string, ChatPageTag[]>();
    for (const hash of requested) result.set(hash, []);
    if (requested.length === 0) return result;

    const relatedByHash = await this.buildTagAliasGraph(this.db, userId, requested);
    const allHashes = Array.from(new Set([...relatedByHash.values()].flat())).sort();
    if (allHashes.length === 0) return result;
    const placeholders = allHashes.map((_, index) => `$${index + 2}`).join(", ");
    const rows = await this.db.query<
      TagRecord & {
        chat_hash: string;
        link_created_by: TagOrigin;
        link_created_by_client_name: string | null;
      }
    >(
      `SELECT ct.jid_hash AS chat_hash,
              ct.created_by AS link_created_by,
              ct.created_by_client_name AS link_created_by_client_name,
              t.id, t.user_id, t.name, t.name_normalized, t.color_key, t.color_hex,
              t.created_by, t.created_by_client_name, t.updated_by, t.created_at, t.updated_at
       FROM chat_tags ct
       JOIN tags t ON t.user_id = ct.user_id AND t.id = ct.tag_id
       WHERE ct.user_id = $1 AND ct.jid_hash IN (${placeholders})
       ORDER BY t.name_normalized ASC, t.id ASC`,
      [userId, ...allHashes],
    );

    type LinkAggregate = {
      tag: TagRecord;
      linkCreatedBy: TagOrigin;
      linkCreatedByClientName: string | null;
    };
    const linksByHash = new Map<string, Map<string, LinkAggregate>>();
    for (const row of rows.rows) {
      const {
        chat_hash: chatHash,
        link_created_by: linkCreatedBy,
        link_created_by_client_name: linkCreatedByClientName,
        ...tag
      } = row;
      let byTag = linksByHash.get(chatHash);
      if (!byTag) {
        byTag = new Map();
        linksByHash.set(chatHash, byTag);
      }
      const existing = byTag.get(tag.id);
      if (!existing) {
        byTag.set(tag.id, { tag, linkCreatedBy, linkCreatedByClientName });
      } else if (linkCreatedBy === "assistant" && existing.linkCreatedBy !== "assistant") {
        existing.linkCreatedBy = "assistant";
        existing.linkCreatedByClientName = linkCreatedByClientName;
      } else if (
        existing.linkCreatedBy === "assistant" &&
        linkCreatedBy === "assistant" &&
        !existing.linkCreatedByClientName &&
        linkCreatedByClientName
      ) {
        existing.linkCreatedByClientName = linkCreatedByClientName;
      }
    }

    for (const hash of requested) {
      const byId = new Map<string, LinkAggregate>();
      for (const related of relatedByHash.get(hash) ?? [hash]) {
        for (const aggregate of linksByHash.get(related)?.values() ?? []) {
          const existing = byId.get(aggregate.tag.id);
          if (!existing) {
            byId.set(aggregate.tag.id, {
              tag: aggregate.tag,
              linkCreatedBy: aggregate.linkCreatedBy,
              linkCreatedByClientName: aggregate.linkCreatedByClientName,
            });
          } else if (aggregate.linkCreatedBy === "assistant" && existing.linkCreatedBy !== "assistant") {
            existing.linkCreatedBy = "assistant";
            existing.linkCreatedByClientName = aggregate.linkCreatedByClientName;
          }
        }
      }
      const tags = [...byId.values()]
        .sort((a, b) => {
          const left = a.tag;
          const right = b.tag;
          return left.name_normalized < right.name_normalized
            ? -1
            : left.name_normalized > right.name_normalized
              ? 1
              : left.id < right.id
                ? -1
                : left.id > right.id
                  ? 1
                  : 0;
        })
        .map((aggregate): ChatPageTag => {
          const tag = aggregate.tag;
          const color = resolveTagColor(tag.color_key, tag.color_hex);
          return {
            id: tag.id,
            name: tag.name,
            colorKey: tag.color_key,
            colorHex: tag.color_hex,
            bg: color.bg,
            fg: color.fg,
            createdBy: tag.created_by,
            createdByClientName: tag.created_by_client_name,
            linkCreatedBy: aggregate.linkCreatedBy,
            linkCreatedByClientName: aggregate.linkCreatedByClientName,
          };
        });
      result.set(hash, tags);
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Leitura MCP com tags
  // -------------------------------------------------------------------------

  private async loadAllUserChatTags(userId: string): Promise<{
    tags: TagRecord[];
    tagsById: Map<string, TagRecord>;
    tagsByHash: Map<string, TagRecord[]>;
  }> {
    const tagRows = await this.db.query<TagRecord>(
      `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = $1 ORDER BY name_normalized ASC, id ASC`,
      [userId],
    );
    const tags = tagRows.rows;
    const tagsById = new Map(tags.map((tag) => [tag.id, tag]));
    const links = await this.db.query<{ jid_hash: string; tag_id: string }>(
      "SELECT jid_hash, tag_id FROM chat_tags WHERE user_id = $1 ORDER BY tag_id ASC",
      [userId],
    );
    const tagsByHash = new Map<string, TagRecord[]>();
    for (const link of links.rows) {
      const tag = tagsById.get(link.tag_id);
      if (!tag) continue;
      const list = tagsByHash.get(link.jid_hash) ?? [];
      list.push(tag);
      tagsByHash.set(link.jid_hash, list);
    }
    for (const list of tagsByHash.values()) {
      list.sort((a, b) =>
        a.name_normalized < b.name_normalized
          ? -1
          : a.name_normalized > b.name_normalized
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      );
    }
    return { tags, tagsById, tagsByHash };
  }

  private resolveTagFilterNames(
    allTags: TagRecord[],
    tags: string[],
  ): { tagIds: string[]; unknownTags: string[] } {
    const byName = new Map(allTags.map((tag) => [tag.name_normalized, tag]));
    const seen = new Set<string>();
    const tagIds: string[] = [];
    const unknownTags: string[] = [];
    for (const raw of tags) {
      if (typeof raw !== "string") continue;
      const value = raw.trim();
      if (!value) continue;
      const key = tagNameNormalized(value);
      if (seen.has(key)) continue;
      seen.add(key);
      let normalized: string;
      try {
        normalized = tagNameNormalized(normalizeTagName(value));
      } catch {
        normalized = tagNameNormalized(value);
      }
      const found = byName.get(normalized);
      if (!found) {
        unknownTags.push(value);
        continue;
      }
      if (!tagIds.includes(found.id)) tagIds.push(found.id);
    }
    return { tagIds, unknownTags };
  }

  /**
   * Agrupa as conversas da conta por aliases LID <-> telefone (persistentes e em
   * memória). Broadcasts ficam de fora. Um grupo só é legível se todas as linhas
   * conhecidas da conversa forem legíveis; o representante é a linha legível mais
   * recente.
   */
  private async loadConversationGroups(userId: string): Promise<{
    user: UserRow | null;
    groups: McpConversationGroup[];
  }> {
    await this.flushPendingTagAliases(userId);
    const user = await this.getUser(userId);
    if (!user) return { user: null, groups: [] };
    const result = await this.db.query<ChatDbRow>(
      `SELECT ${CHAT_COLUMNS} FROM chats WHERE user_id = $1`,
      [userId],
    );
    const rows: McpChatRowRef[] = [];
    for (const raw of result.rows) {
      const chat = this.toChat(raw);
      if (!chat || isBroadcastJid(chat.jid)) continue;
      rows.push({ hash: raw.jid_hash, chat });
    }
    const parent = new Map<string, string>();
    const nodes = new Set<string>();
    const addNode = (hash: string): void => {
      if (!hash) return;
      nodes.add(hash);
      if (!parent.has(hash)) parent.set(hash, hash);
    };
    const find = (hash: string): string => {
      let root = hash;
      while (parent.get(root) !== root) root = parent.get(root)!;
      let current = hash;
      while (parent.get(current) !== current) {
        const next = parent.get(current)!;
        parent.set(current, root);
        current = next;
      }
      return root;
    };
    const union = (a: string, b: string): void => {
      if (!a || !b) return;
      addNode(a);
      addNode(b);
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) parent.set(rootB, rootA);
    };
    for (const row of rows) addNode(row.hash);
    const aliasRows = await this.db.query<{ jid_hash: string; alias_jid_hash: string }>(
      "SELECT jid_hash, alias_jid_hash FROM chat_tag_aliases WHERE user_id = $1",
      [userId],
    );
    for (const alias of aliasRows.rows) union(alias.jid_hash, alias.alias_jid_hash);
    for (const row of rows) {
      const alias = this.identity.aliasOf(userId, row.chat.jid);
      if (!alias) continue;
      const normalized = normalizeChatJid(alias);
      if (normalized) union(row.hash, this.jidHash(normalized));
    }
    const hashesByRoot = new Map<string, string[]>();
    for (const node of nodes) {
      const root = find(node);
      const list = hashesByRoot.get(root) ?? [];
      list.push(node);
      hashesByRoot.set(root, list);
    }
    const rowsByRoot = new Map<string, McpChatRowRef[]>();
    for (const row of rows) {
      const root = find(row.hash);
      const list = rowsByRoot.get(root) ?? [];
      list.push(row);
      rowsByRoot.set(root, list);
    }
    const timeOf = (value: Date | string | null | undefined): number | null => {
      if (value === null || value === undefined) return null;
      const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
      return Number.isFinite(ms) ? ms : null;
    };
    const compareRows = (a: McpChatRowRef, b: McpChatRowRef): number => {
      const at = timeOf(a.chat.last_message_at);
      const bt = timeOf(b.chat.last_message_at);
      if (at === null && bt === null) return a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0;
      if (at === null) return 1;
      if (bt === null) return -1;
      if (at !== bt) return bt - at;
      return a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0;
    };
    const groups: McpConversationGroup[] = [];
    for (const [root, rootRows] of rowsByRoot) {
      if (rootRows.length === 0) continue;
      const readable = rootRows.every((row) =>
        canRead(user.permission_mode, {
          jid: row.chat.jid,
          isGroup: row.chat.is_group,
          permission: row.chat.permission,
        }),
      );
      const representative = readable ? [...rootRows].sort(compareRows)[0] ?? null : null;
      groups.push({
        hashes: [...(hashesByRoot.get(root) ?? [root])].sort(),
        rows: rootRows,
        readable,
        representative,
      });
    }
    return { user, groups };
  }

  private matchedGroupsForTagFilter(
    groups: McpConversationGroup[],
    tagsByHash: Map<string, TagRecord[]>,
    tagIds: string[],
    unknownTags: string[],
    match: TagsMatchMode,
  ): Array<{ group: McpConversationGroup; representative: McpChatRowRef; tags: TagRecord[] }> {
    if (tagIds.length === 0) return [];
    const matched: Array<{ group: McpConversationGroup; representative: McpChatRowRef; tags: TagRecord[] }> = [];
    for (const group of groups) {
      if (!group.readable || !group.representative) continue;
      const byId = new Map<string, TagRecord>();
      for (const hash of group.hashes) {
        for (const tag of tagsByHash.get(hash) ?? []) byId.set(tag.id, tag);
      }
      const present = new Set(byId.keys());
      const ok =
        match === "all"
          ? unknownTags.length === 0 && tagIds.every((id) => present.has(id))
          : tagIds.some((id) => present.has(id));
      if (!ok) continue;
      const tags = [...byId.values()].sort((a, b) =>
        a.name_normalized < b.name_normalized
          ? -1
          : a.name_normalized > b.name_normalized
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      );
      matched.push({ group, representative: group.representative, tags });
    }
    return matched;
  }

  async listReadableTagsForMcp(userId: string): Promise<McpReadableTag[]> {
    const { user, groups } = await this.loadConversationGroups(userId);
    if (!user) return [];
    const { tags } = await this.loadAllUserChatTags(userId);
    const links = await this.db.query<{ jid_hash: string; tag_id: string }>(
      "SELECT jid_hash, tag_id FROM chat_tags WHERE user_id = $1",
      [userId],
    );
    const tagIdsByHash = new Map<string, Set<string>>();
    for (const link of links.rows) {
      let set = tagIdsByHash.get(link.jid_hash);
      if (!set) {
        set = new Set();
        tagIdsByHash.set(link.jid_hash, set);
      }
      set.add(link.tag_id);
    }
    const webhookRows = await this.db.query<{ tag_id: string }>(
      "SELECT tag_id FROM outbound_webhook_tags WHERE user_id = $1",
      [userId],
    );
    const webhookTagIds = new Set(webhookRows.rows.map((row) => row.tag_id));
    const counts = new Map<string, number>();
    for (const group of groups) {
      if (!group.readable) continue;
      const groupTagIds = new Set<string>();
      for (const hash of group.hashes) {
        for (const tagId of tagIdsByHash.get(hash) ?? []) groupTagIds.add(tagId);
      }
      for (const tagId of groupTagIds) counts.set(tagId, (counts.get(tagId) ?? 0) + 1);
    }
    return tags.map((tag) => ({
      tag_id: tag.id,
      name: tag.name,
      color: tag.color_key === "custom" ? (tag.color_hex ?? "") : tag.color_key,
      chat_count: counts.get(tag.id) ?? 0,
      used_in_webhook: webhookTagIds.has(tag.id),
    }));
  }

  async listReadableChatsForMcp(
    userId: string,
    options: McpChatListOptions = {},
  ): Promise<McpChatListResult> {
    const requestedLimit = Number(options.limit ?? 20);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(20, Math.max(1, Math.trunc(requestedLimit)))
      : 20;
    let filter: { tags: string[]; match: TagsMatchMode } | null = null;
    if (options.tags !== undefined || options.tagsMatch !== undefined) {
      filter = validateTagFilter(options.tags, options.tagsMatch);
    }
    if (!filter) {
      const chats = (await this.readableChats(userId)).slice(0, limit);
      const hashes = chats.map((chat) => this.jidHash(chat.jid));
      const tagsByHash = await this.listChatTagsByHashes(userId, hashes);
      return {
        chats: chats.map((chat) => {
          const hash = this.jidHash(chat.jid);
          return {
            ...chat,
            tags: (tagsByHash.get(hash) ?? []).map((tag) => tag.name),
          };
        }),
        unknownTags: [],
      };
    }
    const { user, groups } = await this.loadConversationGroups(userId);
    if (!user) return { chats: [], unknownTags: [] };
    const { tags: allTags, tagsByHash } = await this.loadAllUserChatTags(userId);
    const { tagIds, unknownTags } = this.resolveTagFilterNames(allTags, filter.tags);
    const matched = this.matchedGroupsForTagFilter(groups, tagsByHash, tagIds, unknownTags, filter.match);
    const timeOf = (value: Date | string | null | undefined): number | null => {
      if (value === null || value === undefined) return null;
      const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
      return Number.isFinite(ms) ? ms : null;
    };
    matched.sort((a, b) => {
      const at = timeOf(a.representative.chat.last_message_at);
      const bt = timeOf(b.representative.chat.last_message_at);
      if (at === null && bt === null) {
        return a.representative.hash < b.representative.hash ? -1 : a.representative.hash > b.representative.hash ? 1 : 0;
      }
      if (at === null) return 1;
      if (bt === null) return -1;
      if (at !== bt) return bt - at;
      return a.representative.hash < b.representative.hash ? -1 : a.representative.hash > b.representative.hash ? 1 : 0;
    });
    return {
      chats: matched.slice(0, limit).map(({ representative, tags }) => ({
        ...representative.chat,
        tags: tags.map((tag) => tag.name),
      })),
      unknownTags,
    };
  }

  private async assertConversationMatchesTagFilter(
    userId: string,
    chatJid: string,
    filter: { tags: string[]; match: TagsMatchMode },
  ): Promise<void> {
    const { user, groups } = await this.loadConversationGroups(userId);
    if (!user) throw new Error(TAG_ERROR_CHAT_TAGS_MISMATCH);
    const seedHash = this.jidHash(chatJid);
    const group = groups.find((candidate) => candidate.hashes.includes(seedHash));
    if (group && !group.readable) throw new Error(TAG_ERROR_CHAT_TAGS_MISMATCH);
    const { tags: allTags, tagsByHash } = await this.loadAllUserChatTags(userId);
    const { tagIds, unknownTags } = this.resolveTagFilterNames(allTags, filter.tags);
    if (tagIds.length === 0) throw new Error(TAG_ERROR_CHAT_TAGS_MISMATCH);
    const groupHashes = group?.hashes ?? [seedHash];
    const present = new Set<string>();
    for (const hash of groupHashes) {
      for (const tag of tagsByHash.get(hash) ?? []) present.add(tag.id);
    }
    const matches =
      filter.match === "all"
        ? unknownTags.length === 0 && tagIds.every((id) => present.has(id))
        : tagIds.some((id) => present.has(id));
    if (!matches) throw new Error(TAG_ERROR_CHAT_TAGS_MISMATCH);
  }

  async listRecentChats(userId: string, limit = 100): Promise<ChatRow[]> {
    const result = await this.db.query<ChatDbRow>(
      `SELECT ${CHAT_COLUMNS} FROM chats WHERE user_id = $1 ORDER BY last_message_at DESC NULLS LAST LIMIT $2`,
      [userId, limit],
    );
    return result.rows
      .map((row) => this.toChat(row))
      .filter((chat): chat is ChatRow => chat !== null && !isBroadcastJid(chat.jid));
  }

  /** Todas as conversas individuais (usado para enriquecer/resolver JIDs @lid). */
  private async listIndividualChats(userId: string): Promise<ChatRow[]> {
    const result = await this.db.query<ChatDbRow>(
      `SELECT ${CHAT_COLUMNS} FROM chats WHERE user_id = $1 AND is_group = FALSE ORDER BY last_message_at DESC NULLS LAST`,
      [userId],
    );
    return result.rows.map((row) => this.toChat(row)).filter((chat): chat is ChatRow => chat !== null);
  }

  /** Todos os JIDs salvos da conta, sem limite (para resolver tokens opacos). */
  private async listAllChatJids(userId: string): Promise<string[]> {
    const result = await this.db.query<{ jid_enc: string }>(
      "SELECT jid_enc FROM chats WHERE user_id = $1",
      [userId],
    );
    return result.rows
      .map((row) => {
        try {
          return decryptText(this.key, row.jid_enc);
        } catch {
          return null;
        }
      })
      .filter((jid): jid is string => jid !== null);
  }

  async getChat(userId: string, jid: string): Promise<ChatRow | null> {
    const result = await this.db.query<ChatDbRow>(
      `SELECT ${CHAT_COLUMNS} FROM chats WHERE user_id = $1 AND jid_hash = $2`,
      [userId, this.jidHash(jid)],
    );
    const row = result.rows[0];
    return row ? this.toChat(row) : null;
  }

  /**
   * Reconsulta a conversa no flush do webhook de saída: exige que ainda exista,
   * que seja legível pelo modo atual e que nenhum alias conhecido do par 1:1
   * esteja bloqueado. Devolve o nome já sanitizado (nome só de telefone vira null).
   */
  async getReadableChatForOutbound(userId: string, jid: string): Promise<ChatRow | null> {
    const user = await this.getUser(userId);
    if (!user) return null;
    const chat = await this.getChat(userId, jid);
    if (!chat) return null;
    if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return null;
    }
    const normalized = normalizeChatJid(chat.jid);
    for (const related of this.relatedChatJids(userId, chat.jid)) {
      if (related === normalized) continue;
      const row = await this.getChat(userId, related);
      if (row && !canRead(user.permission_mode, { jid: row.jid, isGroup: row.is_group, permission: row.permission })) {
        return null;
      }
    }
    return { ...chat, name: sanitizeChatName(chat.name) };
  }

  async upsertChat(userId: string, input: { jid: string; name?: string | null; isGroup: boolean; at?: Date }): Promise<void> {
    // Status, listas de transmissão e canais nunca viram conversa/grupo no painel.
    if (isBroadcastJid(input.jid)) return;
    const hash = this.jidHash(input.jid);
    const name = sanitizeChatName(input.name);
    const existing = await this.db.query<{ jid_hash: string }>(
      "SELECT jid_hash FROM chats WHERE user_id = $1 AND jid_hash = $2",
      [userId, hash],
    );
    if (!existing.rows[0]) {
      await this.db.transaction(async (tx) => {
        // Serializa com a gravação de âncoras pendentes para não perder a âncora na corrida.
        await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
        await tx.query(
          "INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (user_id, jid_hash) DO NOTHING",
          [
            userId,
            hash,
            encryptText(this.key, input.jid),
            name,
            input.isGroup,
            initialPermission(input.isGroup),
            (input.at ?? new Date()).toISOString(),
          ],
        );
      });
      await this.reconcilePendingAnchors(userId, [input.jid]);
      return;
    }
    // Nome vazio nunca apaga um nome já conhecido (ex.: assunto do grupo): COALESCE mantém o anterior.
    // last_message_at só avança: o HistorySync entrega mensagens fora de ordem e lotes antigos
    // não podem fazer a conversa "voltar no tempo" na lista.
    await this.db.query(
      "UPDATE chats SET name = COALESCE($3, name), last_message_at = CASE WHEN $4::timestamptz IS NULL THEN last_message_at WHEN last_message_at IS NULL OR last_message_at < $4::timestamptz THEN $4::timestamptz ELSE last_message_at END WHERE user_id = $1 AND jid_hash = $2",
      [userId, hash, name, input.at ? input.at.toISOString() : null],
    );
  }

  async setChatPermission(userId: string, jid: string, permission: ChatPermission): Promise<boolean> {
    const normalizedJid = normalizeChatJid(jid);
    const relatedJids = this.relatedChatJids(userId, jid);
    const allRelatedHashes = Array.from(new Set(relatedJids.map((candidate) => this.jidHash(candidate))));
    const aliasHashes = relatedJids
      .filter((candidate) => candidate !== normalizedJid)
      .map((candidate) => this.jidHash(candidate));
    return this.db.transaction(async (tx) => {
      const userResult = await tx.query<{ permission_mode: PermissionMode }>(
        "SELECT permission_mode FROM users WHERE id = $1 FOR SHARE",
        [userId],
      );
      const mode: PermissionMode = userResult.rows[0]?.permission_mode ?? "except_blocked";
      const readableSql = mode === "allowlist" ? "$3 IN ('read', 'reply')" : "$3 <> 'blocked'";
      const result = await tx.query<{ jid_hash: string; is_group: boolean }>(
        `UPDATE chats SET permission = $3,
           sync_anchor_enc = CASE WHEN ${readableSql} THEN sync_anchor_enc ELSE NULL END
         WHERE user_id = $1 AND jid_hash = $2 RETURNING jid_hash, is_group`,
        [userId, this.jidHash(jid), permission],
      );
      const row = result.rows[0];
      const readable = row
        ? canRead(mode, { jid, isGroup: row.is_group, permission })
        : canRead(mode, { jid, isGroup: false, permission });
      if (!readable) {
        // Bloquear um identificador (@lid ou telefone) também apaga referências pendentes
        // e a referência persistida do par conhecido.
        if (row && aliasHashes.length > 0) {
          const placeholders = aliasHashes.map((_, i) => `$${i + 2}`).join(", ");
          await tx.query(
            `UPDATE chats SET sync_anchor_enc = NULL WHERE user_id = $1 AND jid_hash IN (${placeholders})`,
            [userId, ...aliasHashes],
          );
        }
        await this.deletePendingRows(tx, userId, allRelatedHashes);
      }
      if (!row) return false;
      return true;
    });
  }

  async setBulkChatPermission(userId: string, jids: string[], permission: ChatPermission): Promise<number> {
    if (jids.length === 0) return 0;
    let updated = 0;
    for (const jid of jids) {
      const ok = await this.setChatPermission(userId, jid, permission);
      if (ok) updated += 1;
    }
    return updated;
  }

  /**
   * Configurações gerais: aplica a mesma permissão a um escopo inteiro.
   * Só aceita blocked/read — envio (reply) nunca é liberado em massa.
   */
  async setAllChatPermissions(
    userId: string,
    scope: "all" | "individuals" | "groups",
    permission: "blocked" | "read",
  ): Promise<number> {
    const scopeClause = scope === "groups"
      ? "AND is_group = TRUE"
      : scope === "individuals"
        ? "AND is_group = FALSE"
        : "";
    const result = await this.db.query<{ jid_hash: string }>(
      `UPDATE chats SET permission = $2,
         sync_anchor_enc = CASE WHEN $2 = 'blocked' THEN NULL ELSE sync_anchor_enc END
       WHERE user_id = $1 ${scopeClause} RETURNING jid_hash`,
      [userId, permission],
    );
    if (permission === "blocked") {
      // Pendências não têm tipo (grupo/individual) nem linha em chats; ao bloquear em
      // massa, remove todas para nunca reaplicar âncora numa conversa bloqueada.
      await this.db.query("DELETE FROM pending_sync_anchors WHERE user_id = $1", [userId]);
    }
    return result.rows.length;
  }

  async setPermissionMode(userId: string, mode: PermissionMode): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query("UPDATE users SET permission_mode = $2 WHERE id = $1", [userId, mode]);
      // Referências persistidas só existem para conversas legíveis no modo atual;
      // a troca de modo e a limpeza acontecem na mesma transação.
      const clearSql = mode === "allowlist" ? "permission NOT IN ('read', 'reply')" : "permission = 'blocked'";
      const cleared = await tx.query<{ jid_hash: string; jid_enc: string }>(
        `UPDATE chats SET sync_anchor_enc = NULL WHERE user_id = $1 AND ${clearSql} RETURNING jid_hash, jid_enc`,
        [userId],
      );
      if (cleared.rows.length > 0) {
        const hashes = new Set<string>();
        for (const row of cleared.rows) {
          hashes.add(row.jid_hash);
          try {
            const jid = decryptText(this.key, row.jid_enc);
            for (const related of this.relatedChatJids(userId, jid)) hashes.add(this.jidHash(related));
          } catch {
            // JID ilegível: ainda limpa pelo hash da própria linha.
          }
        }
        await this.deletePendingRows(tx, userId, [...hashes]);
      }
    });
  }

  /** Retenção do cache efêmero em horas (1, 6, 24, 72, 120 ou 168). Reduzir recalcula e apaga o excedente na hora. */
  async setRetention(userId: string, hours: RetentionHours): Promise<number> {
    const normalized = normalizeRetentionHours(hours);
    const ttlMs = normalized * HOUR_MS;
    return this.withUserQueue(userId, async () => {
      await this.db.query("UPDATE users SET retention_hours = $2 WHERE id = $1", [userId, normalized]);
      this.onDemandRequests.delete(userId);
      this.gapAnchors.delete(userId);
      const nowMs = Date.now();
      this.pendingUnavailable.delete(userId);
      const before = await this.messages.listUser(userId);
      const removedByTime = await this.messages.retimeUser(userId, ttlMs, nowMs);
      await this.messages.retimeAnchors(userId, ttlMs, nowMs);
      // Reduzir a retenção também reduz o cap por conversa: apara o excedente mais antigo.
      let removedByCap = 0;
      for (const chatHash of new Set(before.map((entry) => entry.chatHash))) {
        const trimmed = await this.messages.trimChat(
          userId,
          chatHash,
          this.perChatCap(normalized, userId, chatHash),
        );
        removedByCap += trimmed.length;
      }
      const removed = removedByTime + removedByCap;
      if (removed > 0) {
        const alive = new Set((await this.messages.listUser(userId)).map((e) => this.erasedKey(e.chatHash, e.waId)));
        this.rememberErased(userId, before.filter((e) => !alive.has(this.erasedKey(e.chatHash, e.waId))), nowMs);
      }
      return removed;
    });
  }

  async clearMessageCache(userId: string): Promise<number> {
    return this.withUserQueue(userId, async () => {
      const nowMs = Date.now();
      const before = await this.messages.listUser(userId);
      const removed = await this.messages.clearUser(userId);
      this.onDemandRequests.delete(userId);
      this.onDemandChats.delete(userId);
      this.gapAnchors.delete(userId);
      this.pendingUnavailable.delete(userId);
      await this.flushPendingTagAliasesQuietly(userId);
      this.clearIdentityState(userId);
      this.rememberErased(userId, before, nowMs);
      return removed;
    });
  }

  async listActiveAgents(userId: string): Promise<ActiveAgentRow[]> {
    const result = await this.db.query<{
      client_id: string;
      client_name: string | null;
      scope: string;
      expires_at: Date | string;
      refresh_expires_at: Date | string | null;
      token_count: string | number;
    }>(
      "SELECT t.client_id, c.client_name, MAX(t.scope) AS scope, MAX(t.expires_at) AS expires_at, MAX(t.refresh_expires_at) AS refresh_expires_at, COUNT(*) AS token_count FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id WHERE t.user_id = $1 AND t.revoked_at IS NULL AND (t.expires_at > NOW() OR (t.refresh_expires_at IS NOT NULL AND t.refresh_expires_at > NOW())) GROUP BY t.client_id, c.client_name ORDER BY MAX(t.expires_at) DESC",
      [userId],
    );
    return result.rows.map((row) => ({
      ...row,
      token_count: Number(row.token_count),
    }));
  }

  async revokeAgent(userId: string, clientId: string): Promise<number> {
    const result = await this.db.query<{ token_hash: string }>(
      "UPDATE oauth_tokens SET revoked_at = NOW() WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL RETURNING token_hash",
      [userId, clientId],
    );
    await this.db.query(
      "UPDATE oauth_codes SET consumed_at = NOW() WHERE user_id = $1 AND client_id = $2 AND consumed_at IS NULL",
      [userId, clientId],
    );
    return result.rows.length;
  }

  async consumeAuthorizationCode(codeHash: string): Promise<OAuthCodeRow | null> {
    const result = await this.db.query<OAuthCodeRow>(
      `UPDATE oauth_codes SET consumed_at = NOW()
       WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING client_id, user_id, redirect_uri, code_challenge, resource, scope`,
      [codeHash],
    );
    return result.rows[0] ?? null;
  }

  async consumeRefreshToken(refreshHash: string): Promise<OAuthTokenRow | null> {
    const result = await this.db.query<OAuthTokenRow>(
      `UPDATE oauth_tokens SET revoked_at = NOW()
       WHERE refresh_hash = $1 AND revoked_at IS NULL AND refresh_expires_at > NOW()
       RETURNING client_id, user_id, resource, scope`,
      [refreshHash],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Resumo de privacidade usando uma única query agregada para as conversas
   * (sem teto de 500 e sem descriptografar nenhum JID) e consultas opcionais
   * ao cache efêmero e aos agentes ativos.
   */
  async getPrivacySummary(userId: string, options: PrivacySummaryOptions = {}): Promise<PrivacySummary> {
    const user = await this.getUser(userId);
    const mode = user?.permission_mode ?? "except_blocked";
    const grouped = await this.db.query<{ is_group: boolean; permission: ChatPermission; jid_enc: string }>(
      "SELECT is_group, permission, jid_enc FROM chats WHERE user_id = $1",
      [userId],
    );
    let totalChats = 0;
    let blockedChats = 0;
    let readOnlyChats = 0;
    let replyChats = 0;
    let groupChats = 0;
    for (const row of grouped.rows) {
      // Status/listas de transmissão/canais gravados como grupo não entram no resumo.
      if (this.isHiddenChatRow(row.jid_enc)) continue;
      const count = 1;
      totalChats += count;
      if (row.is_group) groupChats += count;
      // Só a permissão importa para classificar: nenhum JID é descriptografado.
      const readable = canRead(mode, { jid: "", isGroup: row.is_group, permission: row.permission });
      if (row.permission === "reply") {
        replyChats += count;
      } else if (readable) {
        readOnlyChats += count;
      } else {
        blockedChats += count;
      }
    }
    const includeMessageCache = options.includeMessageCache !== false;
    const cached = includeMessageCache ? await this.messages.listUser(userId) : [];
    const activeAgentsCount = options.activeAgentsCount !== undefined
      ? options.activeAgentsCount
      : (await this.listActiveAgents(userId)).length;
    const oldest = cached.length > 0 ? Math.min(...cached.map((m) => m.sentAtMs)) : null;
    const nextExpiry = cached.length > 0 ? Math.min(...cached.map((m) => m.expiresAtMs)) : null;
    return {
      totalChats,
      blockedChats,
      readOnlyChats,
      replyChats,
      groupChats,
      cachedMessages: cached.length,
      oldestMessageAt: oldest ? new Date(oldest).toISOString() : null,
      nextExpiryAt: nextExpiry ? new Date(nextExpiry).toISOString() : null,
      storedMediaFiles: 0,
      activeAgentsCount,
    };
  }

  /**
   * Contagens dos chips de uma aba, por permissão. Descriptografa o JID só para
   * ignorar Status/listas de transmissão/canais gravados antes como grupo.
   */
  async getChatTabCounts(userId: string, isGroup: boolean): Promise<ChatListCounts> {
    const result = await this.db.query<{ permission: ChatPermission; jid_enc: string }>(
      "SELECT permission, jid_enc FROM chats WHERE user_id = $1 AND is_group = $2",
      [userId, isGroup],
    );
    const counts: ChatListCounts = { all: 0, reply: 0, read: 0, blocked: 0 };
    for (const row of result.rows) {
      if (this.isHiddenChatRow(row.jid_enc)) continue;
      const count = 1;
      counts.all += count;
      if (row.permission === "reply" || row.permission === "read" || row.permission === "blocked") {
        counts[row.permission] += count;
      }
    }
    return counts;
  }

  /** Linha de Status/lista de transmissão/canal (ou JID indecifrável) que não deve aparecer nas listas. */
  private isHiddenChatRow(jidEnc: string): boolean {
    try {
      return isBroadcastJid(decryptText(this.key, jidEnc));
    } catch {
      return true;
    }
  }

  /** Descriptografa apenas as linhas informadas e calcula o token opaco de cada uma. */
  private toChatItems(rows: ChatDbRow[]): Array<ChatRow & { opaqueId: string }> {
    const items: Array<ChatRow & { opaqueId: string }> = [];
    for (const row of rows) {
      const chat = this.toChat(row);
      if (chat) items.push({ ...chat, opaqueId: this.opaqueChatId(chat.jid) });
    }
    return items;
  }

  /**
   * Página da lista de conversas de uma aba. Sem busca textual, pagina direto
   * no banco (ordenado por recência) e só descriptografa os itens da página.
   * Com busca ou filtro de tags, filtra em memória antes da paginação; a busca
   * também encontra nomes de tags vinculadas à conversa.
   */
  async listChatsPage(userId: string, options: ChatPageOptions): Promise<ChatPageResult> {
    const isGroup = options.isGroup;
    const filter: ChatFilter = options.filter ?? "all";
    const requestedLimit = Number(options.limit ?? 40);
    const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.trunc(requestedLimit))) : 40;
    const requestedOffset = Number(options.offset ?? 0);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.trunc(requestedOffset)) : 0;
    const query = (options.query ?? "").trim().toLowerCase();
    const requestedTagIds = Array.from(
      new Set(
        (options.tagIds ?? [])
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    );
    const tagsMatch: TagsMatchMode = options.tagsMatch === "all" ? "all" : "any";
    const hasTagFilter = requestedTagIds.length > 0;
    const counts = await this.getChatTabCounts(userId, isGroup);

    const params: unknown[] = [userId, isGroup];
    let where = "user_id = $1 AND is_group = $2";
    if (filter !== "all") {
      params.push(filter);
      where += ` AND permission = $${params.length}`;
    }

    const result = await this.db.query<ChatDbRow>(
      `SELECT ${CHAT_COLUMNS} FROM chats WHERE ${where} ORDER BY last_message_at DESC NULLS LAST, LOWER(COALESCE(name, '')) ASC`,
      params,
    );
    // O JID é criptografado, então Status/listas de transmissão só podem ser filtrados
    // depois de descriptografar; por isso a página é montada em memória (poucos milhares de linhas).
    const visible = this.toChatItems(result.rows).filter((chat) => !isBroadcastJid(chat.jid));

    let tagsByHash: Map<string, ChatPageTag[]> | null = null;
    const loadTagsForChats = async (chats: Array<ChatRow & { opaqueId: string }>): Promise<Map<string, ChatPageTag[]>> => {
      if (tagsByHash) return tagsByHash;
      tagsByHash = await this.listChatTagsDetailedByHashes(
        userId,
        chats.map((chat) => this.jidHash(chat.jid)),
      );
      return tagsByHash;
    };

    let candidates = visible;
    if (hasTagFilter) {
      const tagMap = await loadTagsForChats(candidates);
      candidates = candidates.filter((chat) => {
        const present = new Set((tagMap.get(this.jidHash(chat.jid)) ?? []).map((tag) => tag.id));
        if (tagsMatch === "all") return requestedTagIds.every((id) => present.has(id));
        return requestedTagIds.some((id) => present.has(id));
      });
    }
    if (query) {
      const tagMap = hasTagFilter ? tagsByHash! : await loadTagsForChats(candidates);
      candidates = candidates.filter((chat) => {
        const label = chatDisplayLabel({ name: chat.name, jid: chat.jid, is_group: chat.is_group });
        const tagNames = (tagMap.get(this.jidHash(chat.jid)) ?? []).map((tag) => tag.name);
        return [
          chat.name ?? "",
          label,
          // @lid não é telefone: não participa da busca pela máscara 4+4.
          isLidJid(chat.jid) ? "" : obfuscatePhone(chat.jid),
          ...tagNames,
        ].some((value) => value.toLowerCase().includes(query));
      });
    }

    const total = candidates.length;
    const page = candidates.slice(offset, offset + limit);
    const pageTagMap = tagsByHash ?? await this.listChatTagsDetailedByHashes(
      userId,
      page.map((chat) => this.jidHash(chat.jid)),
    );
    const items = page.map((chat) => ({
      ...chat,
      tags: pageTagMap.get(this.jidHash(chat.jid)) ?? [],
    }));
    return {
      items,
      total,
      hasMore: offset + items.length < total,
      nextOffset: offset + items.length,
      counts,
    };
  }

  /** Token opaco usado no HTML no lugar do JID (o telefone nunca vai ao navegador). */
  opaqueChatId(jid: string): string {
    return opaqueId(this.key, "chat", jid);
  }

  /**
   * Resolve vários tokens opacos para os JIDs das conversas do usuário.
   * Tokens desconhecidos ou de outras contas são ignorados.
   */
  async resolveOpaqueChatIds(userId: string, opaques: string[]): Promise<string[]> {
    const wanted = new Set(opaques.filter((value) => typeof value === "string" && value.length > 0 && value.length <= 128));
    if (wanted.size === 0) return [];
    const jids = await this.listAllChatJids(userId);
    return jids.filter((jid) => wanted.has(this.opaqueChatId(jid)));
  }

  /** Resolve o token opaco de volta para o JID, restrito às conversas do usuário. */
  async resolveOpaqueChatId(userId: string, opaque: string): Promise<string | null> {
    if (!opaque) return null;
    const jids = await this.listAllChatJids(userId);
    return jids.find((jid) => this.opaqueChatId(jid) === opaque) ?? null;
  }

  private decode(entry: CachedEntry): CachedMessage | null {
    try {
      return JSON.parse(decryptText(this.key, entry.payload)) as CachedMessage;
    } catch {
      return null;
    }
  }

  private isActionMessage(message: ParsedMessage): boolean {
    return Boolean(message.editTargetId || message.revokeTargetId || message.pollVoteTargetId);
  }

  /** Entrada que pode servir como âncora: ignora placeholders antigos de reação/edição, apagadas e cópias editadas. */
  private isAnchorableMessage(message: CachedMessage): boolean {
    if (message.edited) return false;
    if (message.text === "[mensagem apagada]") return false;
    if (message.kind === "other" && message.text === "[mensagem]") return false;
    if (message.undecryptable === true) return false;
    if (message.text.startsWith("[mensagem não descriptografada")) return false;
    return true;
  }

  /** Último recurso de âncora: apenas o placeholder legado de reação/edição, nunca apagadas ou cópias editadas. */
  private isFallbackAnchorMessage(message: CachedMessage): boolean {
    if (message.edited) return false;
    return message.kind === "other" && message.text === "[mensagem]";
  }

  private actionChatHashes(chatJid: string, altChatJid: string | null | undefined): string[] {
    const hashes = [this.jidHash(chatJid)];
    if (altChatJid && altChatJid !== chatJid) hashes.push(this.jidHash(altChatJid));
    return Array.from(new Set(hashes));
  }

  private async isBlockedChat(userId: string, user: UserRow, jid: string | null | undefined): Promise<boolean> {
    if (!jid) return false;
    const chat = await this.getChat(userId, jid);
    if (!chat) return false;
    return !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission });
  }

  private async replaceCachedPayload(
    userId: string,
    chatHash: string,
    waId: string,
    message: CachedMessage,
  ): Promise<boolean> {
    return this.messages.replace(userId, chatHash, waId, encryptText(this.key, JSON.stringify(message)));
  }

  private buildPayload(
    parsed: ParsedMessage,
    chatJid: string,
    sentAt: string,
    expiresAt: string,
  ): CachedMessage {
    const payload: CachedMessage = {
      chatJid,
      waId: parsed.waId,
      senderJid: parsed.senderJid,
      senderName: parsed.senderName,
      fromMe: parsed.fromMe,
      kind: parsed.kind,
      text: parsed.text,
      media: parsed.media,
      sentAt,
      expiresAt,
    };
    if (parsed.senderAltJid) payload.senderAltJid = parsed.senderAltJid;
    if (parsed.mentionJids && parsed.mentionJids.length > 0) payload.mentionJids = parsed.mentionJids;
    if (parsed.mentionAllHint) payload.mentionAllHint = true;
    if (parsed.groupMentionLabels && parsed.groupMentionLabels.length > 0) {
      payload.groupMentionLabels = parsed.groupMentionLabels;
    }
    if (parsed.pollOptions && parsed.pollOptions.length > 0) payload.pollOptions = parsed.pollOptions;
    if (parsed.contentType) payload.contentType = parsed.contentType;
    if (parsed.readable !== undefined) payload.readable = parsed.readable;
    if (parsed.unsupported !== undefined) payload.unsupported = parsed.unsupported;
    if (parsed.undecryptable) payload.undecryptable = true;
    if (parsed.groupMentioned) payload.groupMentioned = true;
    return payload;
  }

  private isPlaceholderPayload(message: CachedMessage): boolean {
    // Mensagem apagada nunca volta a ser substituída por um decrypt posterior.
    if (message.text === "[mensagem apagada]") return false;
    return (
      message.undecryptable === true ||
      message.kind === "unsupported" ||
      message.text.startsWith("[mensagem não descriptografada") ||
      (message.kind === "other" && message.text === "[mensagem]")
    );
  }

  private payloadWithUpdatedContent(decoded: CachedMessage, parsed: ParsedMessage): CachedMessage {
    const next: CachedMessage = {
      ...decoded,
      kind: parsed.kind,
      text: parsed.text,
      media: parsed.media,
      undecryptable: false,
    };
    delete next.undecryptable;
    if (parsed.senderAltJid) next.senderAltJid = parsed.senderAltJid;
    if (parsed.mentionJids) next.mentionJids = parsed.mentionJids;
    else delete next.mentionJids;
    if (parsed.mentionAllHint) next.mentionAllHint = true;
    else delete next.mentionAllHint;
    if (parsed.groupMentionLabels && parsed.groupMentionLabels.length > 0) {
      next.groupMentionLabels = parsed.groupMentionLabels;
    } else {
      delete next.groupMentionLabels;
    }
    if (parsed.pollOptions) next.pollOptions = parsed.pollOptions;
    if (parsed.contentType) next.contentType = parsed.contentType;
    else delete next.contentType;
    if (parsed.readable !== undefined) next.readable = parsed.readable;
    if (parsed.unsupported !== undefined) next.unsupported = parsed.unsupported;
    if (parsed.groupMentioned) next.groupMentioned = true;
    else delete next.groupMentioned;
    return next;
  }

  /** Revoga a original no cache, se existir; nunca cria conversa, âncora ou entrada nova. */
  private async revokeCachedMessage(
    userId: string,
    user: UserRow,
    parsed: ParsedMessage,
    targetId: string,
  ): Promise<void> {
    if (!targetId) return;
    const altChatJid = parsed.altChatJid ?? null;
    const chatHashes = this.actionChatHashesForUser(userId, parsed.chatJid, altChatJid);
    // Se a referência persistida ou a âncora técnica apontava para a mensagem revogada,
    // deixa de usá-la (mesmo que o cache já tenha expirado), para não ancorar numa mensagem apagada.
    for (const chatHash of chatHashes) {
      await this.clearPersistedAnchorIfMatches(userId, chatHash, targetId);
      await this.clearPendingAnchorIfMatches(userId, chatHash, targetId);
      try {
        await this.messages.deleteAnchor(userId, chatHash, targetId);
      } catch {
        // Âncora é auxiliar: uma falha nunca interrompe a revogação.
      }
    }
    // Em conversas 1:1 o bloqueio pode estar no telefone ou no @lid da mesma pessoa.
    if (await this.isBlockedChat(userId, user, parsed.chatJid) || await this.isBlockedChat(userId, user, altChatJid)) {
      return;
    }
    const nowMs = Date.now();
    if (this.wasErased(userId, parsed.chatJid, altChatJid, targetId, nowMs)) return;
    for (const chatHash of chatHashes) {
      const entry = await this.messages.get(userId, chatHash, targetId);
      if (!entry) continue;
      const decoded = this.decode(entry);
      if (!decoded) continue;
      const revoked: CachedMessage = {
        ...decoded,
        kind: "other",
        text: "[mensagem apagada]",
        media: null,
        readable: true,
        unsupported: false,
      };
      delete revoked.undecryptable;
      await this.replaceCachedPayload(userId, chatHash, targetId, revoked);
    }
  }

  /**
   * Aplica uma edição: se a original está no cache, substitui o texto preservando
   * sentAt/expiração; senão guarda a versão "(editada)" com o ID da original como
   * waId (dedupe), respeitando permissão/retenção e sem upsertChat/âncora.
   */
  private async applyEdit(userId: string, parsed: ParsedMessage, targetId: string): Promise<void> {
    const user = await this.getUser(userId);
    if (!user) return;
    const altChatJid = parsed.altChatJid ?? null;
    // Em conversas 1:1 o bloqueio pode estar no telefone ou no @lid da mesma pessoa.
    if (await this.isBlockedChat(userId, user, parsed.chatJid) || await this.isBlockedChat(userId, user, altChatJid)) {
      return;
    }
    const nowMs = Date.now();
    if (this.wasErased(userId, parsed.chatJid, altChatJid, targetId, nowMs)) return;
    const chatHashes = this.actionChatHashes(parsed.chatJid, altChatJid);
    let found = false;
    for (const chatHash of chatHashes) {
      const existing = await this.messages.get(userId, chatHash, targetId);
      if (!existing) continue;
      const decoded = this.decode(existing);
      if (!decoded) continue;
      found = true;
      const text = decoded.edited && !parsed.text.endsWith(" (editada)")
        ? `${parsed.text} (editada)`
        : parsed.text;
      await this.replaceCachedPayload(
        userId,
        chatHash,
        targetId,
        {
          ...this.payloadWithUpdatedContent(decoded, parsed),
          text,
        },
      );
    }
    if (found) return;
    const chat = await this.getChat(userId, parsed.chatJid);
    if (!chat) return;
    if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return;
    }
    const hours = normalizeRetentionHours(user.retention_hours);
    const sentAtMs = parsed.sentAt.getTime();
    const expiresAtMs = sentAtMs + hours * HOUR_MS;
    if (expiresAtMs <= nowMs) return;
    const payload: CachedMessage = {
      ...this.buildPayload(parsed, parsed.chatJid, parsed.sentAt.toISOString(), new Date(expiresAtMs).toISOString()),
      waId: targetId,
      text: parsed.text.endsWith(" (editada)") ? parsed.text : `${parsed.text} (editada)`,
      edited: true,
    };
    const chatHash = this.jidHash(parsed.chatJid);
    await this.messages.put(
      {
        userId,
        chatHash,
        waId: targetId,
        payload: encryptText(this.key, JSON.stringify(payload)),
        sentAtMs,
        expiresAtMs,
      },
      this.perChatCap(hours, userId, chatHash),
    );
  }

  private async applyPollVote(userId: string, parsed: ParsedMessage, targetId: string): Promise<void> {
    if (!targetId) return;
    const user = await this.getUser(userId);
    if (!user) return;
    const altChatJid = parsed.altChatJid ?? null;
    if (await this.isBlockedChat(userId, user, parsed.chatJid) || await this.isBlockedChat(userId, user, altChatJid)) {
      return;
    }
    const nowMs = Date.now();
    if (this.wasErased(userId, parsed.chatJid, altChatJid, targetId, nowMs)) return;
    const chatHashes = this.actionChatHashes(parsed.chatJid, altChatJid);
    let applied = false;
    for (const chatHash of chatHashes) {
      const existing = await this.messages.get(userId, chatHash, targetId);
      if (!existing) continue;
      const decoded = this.decode(existing);
      if (!decoded || decoded.kind !== "poll") continue;
      let selected = (parsed.pollVoteOptions ?? []).map((option) => option.trim()).filter(Boolean);
      if (selected.length === 0 && parsed.pollVoteHashes && parsed.pollVoteHashes.length > 0 && decoded.pollOptions) {
        const byHash = new Map<string, string>();
        for (const option of decoded.pollOptions) {
          const hash = createHash("sha256").update(option, "utf8").digest("base64");
          byHash.set(hash, option);
        }
        selected = parsed.pollVoteHashes
          .map((hash) => byHash.get(hash))
          .filter((option): option is string => Boolean(option));
      }
      if (selected.length === 0) continue;
      if (!applied) {
        await this.learnFromParsed(userId, parsed);
        applied = true;
      }
      const voterJid = normalizeChatJid(parsed.senderJid || "") || "desconhecido";
      const pollVotes: Record<string, string[]> = { ...(decoded.pollVotes ?? {}) };
      pollVotes[voterJid] = selected;
      await this.replaceCachedPayload(userId, chatHash, targetId, {
        ...decoded,
        pollVotes,
      });
    }
  }

  /** Retorna true quando gravou uma mensagem nova (não duplicada) no cache. */
  async ingestParsed(userId: string, parsed: ParsedMessage): Promise<boolean> {
    const stored = await this.ingestParsedCore(userId, parsed);
    await this.flushPendingTagAliasesQuietly(userId);
    return stored;
  }

  private async ingestParsedCore(userId: string, parsed: ParsedMessage): Promise<boolean> {
    // Status/listas de transmissão/canais não são conversas: nada é gravado (nem âncora).
    if (isBroadcastJid(parsed.chatJid)) return false;
    // Aprende o par @lid <-> telefone trazido pelo evento antes de qualquer checagem de alias.
    if (!parsed.isGroup && parsed.altChatJid) {
      this.identity.rememberPair(userId, parsed.chatJid, parsed.altChatJid);
    }
    // Ações (edição/revogação/voto) são tratadas antes de upsertChat/rememberAnchor:
    // não criam conversa, não viram âncora e não atualizam preview/last_message_at.
    if (parsed.revokeTargetId) {
      const user = await this.getUser(userId);
      if (!user) return false;
      await this.revokeCachedMessage(userId, user, parsed, parsed.revokeTargetId);
      return false;
    }
    if (parsed.pollVoteTargetId) {
      await this.applyPollVote(userId, parsed, parsed.pollVoteTargetId);
      return false;
    }
    if (parsed.editTargetId) {
      await this.applyEdit(userId, parsed, parsed.editTargetId);
      return false;
    }
    const user = await this.getUser(userId);
    if (!user) return false;
    const sameChatAsSender =
      !parsed.isGroup &&
      parsed.fromMe &&
      Boolean(parsed.senderName) &&
      normalizeChatJid(parsed.chatJid) === normalizeChatJid(parsed.senderJid);
    await this.upsertChat(userId, {
      jid: parsed.chatJid,
      // Quando fromMe=true, senderName é o PushName do próprio dono da conta, nunca o nome do contato.
      // A exceção é o chat consigo mesmo (@lid ou mesmo número): aí o dono é o contato.
      name: parsed.isGroup
        ? undefined
        : parsed.fromMe
          ? sameChatAsSender
            ? `${parsed.senderName} (você)`
            : undefined
          : parsed.senderName,
      isGroup: parsed.isGroup,
      at: parsed.sentAt,
    });
    const altChatJid = parsed.altChatJid ?? null;
    const chatHash = this.jidHash(parsed.chatJid);
    // Dedupe por waId também no hash do alias 1:1 (@lid <-> telefone). Se o
    // placeholder estiver no alias, substitui lá mesmo para não duplicar.
    let existingHash: string | null = null;
    let existingEntry: CachedEntry | null = null;
    for (const candidateHash of this.actionChatHashes(parsed.chatJid, altChatJid)) {
      const entry = await this.messages.get(userId, candidateHash, parsed.waId);
      if (entry) {
        existingHash = candidateHash;
        existingEntry = entry;
        break;
      }
    }
    const existingDecodedForAnchor = existingEntry ? this.decode(existingEntry) : null;
    const parsedIsPlaceholder = parsed.text === "[mensagem apagada]"
      || parsed.text.startsWith("[mensagem não descriptografada");
    if (!parsed.undecryptable && !parsedIsPlaceholder && existingDecodedForAnchor?.text !== "[mensagem apagada]") {
      // Âncora técnica (ID + direção + horário, sem conteúdo) também em memória temporária
      // para conversas bloqueadas, para permitir sincronizar o histórico na hora em que a
      // conversa for liberada. A referência persistida no banco só vale para conversas liberadas.
      // Undecryptable e mensagem apagada não viram âncora.
      await this.rememberAnchor(
        userId,
        user,
        parsed.chatJid,
        {
          waId: parsed.waId,
          fromMe: parsed.fromMe,
          sentAtMs: parsed.sentAt.getTime(),
          ...(parsed.senderJid?.trim() ? { senderJid: parsed.senderJid.trim() } : {}),
        },
        altChatJid,
      );
    }
    // Mensagens de conversas bloqueadas não entram no cache (economia de memória temporária e privacidade).
    const chat = await this.getChat(userId, parsed.chatJid);
    if (!chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return false;
    }
    // Em conversas 1:1 o bloqueio pode estar no telefone ou no @lid da mesma pessoa.
    if (await this.isBlockedChat(userId, user, altChatJid)) return false;
    await this.learnFromParsed(userId, parsed);
    const hours = normalizeRetentionHours(user.retention_hours);
    const expiresAtMs = parsed.sentAt.getTime() + hours * HOUR_MS;
    if (existingEntry && existingHash) {
      // Undecryptable tardio nunca sobrescreve conteúdo real já gravado.
      if (parsed.undecryptable) return false;
      const decoded = this.decode(existingEntry);
      if (!decoded) return false;
      if (this.isPlaceholderPayload(decoded) && !parsed.unsupported && parsed.kind !== "unsupported") {
        const payload = this.buildPayload(
          parsed,
          decoded.chatJid || parsed.chatJid,
          new Date(existingEntry.sentAtMs).toISOString(),
          new Date(existingEntry.expiresAtMs).toISOString(),
        );
        await this.replaceCachedPayload(userId, existingHash, parsed.waId, payload);
      }
      return false;
    }
    if (expiresAtMs <= Date.now()) return false;
    const payload = this.buildPayload(
      parsed,
      parsed.chatJid,
      parsed.sentAt.toISOString(),
      new Date(expiresAtMs).toISOString(),
    );
    return this.messages.put(
      {
        userId,
        chatHash,
        waId: parsed.waId,
        payload: encryptText(this.key, JSON.stringify(payload)),
        sentAtMs: parsed.sentAt.getTime(),
        expiresAtMs,
      },
      this.perChatCap(hours, userId, chatHash),
    );
  }

  private readUnavailableRequestId(event: Record<string, unknown>): string | null {
    const sources: Record<string, unknown>[] = [event];
    for (const key of ["Info", "info"]) {
      const nested = event[key];
      if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        sources.push(nested as Record<string, unknown>);
      }
    }
    for (const source of sources) {
      for (const [key, value] of Object.entries(source)) {
        if (key.toLowerCase() !== "unavailablerequestid") continue;
        if (typeof value === "string" && value.trim()) return value.trim();
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
      }
    }
    return null;
  }

  /**
   * Ingestão ao vivo de mensagem. Retorna true quando gravou uma mensagem nova
   * (não duplicada) no cache. Só este caminho e o de UndecryptableMessage
   * disparam o webhook de saída; HistorySync e backfill sob demanda não.
   */
  async ingestWebhookEvent(userId: string, event: Record<string, unknown>): Promise<boolean> {
    const parsed = parseMessageEvent(event);
    if (!parsed) return false;
    const unavailableRequestId = this.readUnavailableRequestId(event);
    const pending = this.matchPendingUnavailable(userId, parsed, unavailableRequestId);
    const storedNew = await this.ingestParsed(userId, parsed);
    if (pending) {
      await this.finishRequestedUnavailableMessage(userId, parsed, pending);
      // A chegada só cumpriu um pedido de mensagem indisponível (backfill): não é mensagem nova.
      return storedNew;
    }
    if (storedNew) await this.emitLiveMessageForOutbound(userId, parsed);
    return storedNew;
  }

  private matchPendingUnavailable(
    userId: string,
    parsed: ParsedMessage,
    unavailableRequestId: string | null,
  ): PendingUnavailableRequest | null {
    if (isBroadcastJid(parsed.chatJid)) return null;
    if (parsed.revokeTargetId || parsed.pollVoteTargetId || parsed.editTargetId) return null;
    return this.findPendingUnavailableForMessage(userId, parsed, unavailableRequestId, Date.now());
  }

  /**
   * Depois da ingestão normal: se a resposta casa com um pedido nosso e ainda não está no cache
   * (por exemplo, porque é mais antiga que a retenção), grava criptografada por 1h, como o ON_DEMAND.
   * Revalida bloqueio e mensagens apagadas na chegada. Sempre encerra o pedido pendente.
   */
  private async finishRequestedUnavailableMessage(
    userId: string,
    parsed: ParsedMessage,
    pending: PendingUnavailableRequest,
  ): Promise<void> {
    try {
      if (pending.fulfilled) return;
      const user = await this.getUser(userId);
      if (!user) return;
      const nowMs = Date.now();
      const related = this.relatedChatJids(userId, parsed.chatJid, parsed.altChatJid ?? null);
      const aliases = Array.from(new Set([pending.chatJid, ...pending.aliases, ...related]));
      if (!(await this.isRequestedConversationReadable(userId, user, pending.chatJid, aliases))) return;
      if (aliases.some((jid) => this.wasErased(userId, jid, null, parsed.waId, nowMs))) return;
      for (const jid of aliases) {
        const entry = await this.messages.get(userId, this.jidHash(jid), parsed.waId);
        if (!entry) continue;
        const decoded = this.decode(entry);
        if (decoded && !this.isPlaceholderPayload(decoded)) return;
      }
      const hours = normalizeRetentionHours(user.retention_hours);
      if (parsed.sentAt.getTime() + hours * HOUR_MS > nowMs) return;
      await this.storeRequestedOlderMessage(userId, user, parsed, pending, nowMs);
    } finally {
      this.settlePendingUnavailable(pending);
    }
  }

  /** Webhook UndecryptableMessage: grava placeholder transparente, sem âncora, respeitando bloqueio e retenção. */
  async ingestUndecryptableEvent(userId: string, event: Record<string, unknown>): Promise<boolean> {
    const parsed = parseUndecryptableEvent(event);
    if (!parsed) return false;
    const storedNew = await this.ingestParsed(userId, parsed);
    if (storedNew) await this.emitLiveMessageForOutbound(userId, parsed);
    return storedNew;
  }

  /**
   * Importa o histórico recente que o WhatsApp envia logo após o pareamento (evento HistorySync).
   * Só entram mensagens dentro da retenção configurada pelo usuário (1h, 6h, 24h, 3 dias/72h, 5 dias/120h ou 7 dias/168h),
   * com expiração = envio + retenção (uma mensagem de 20h atrás expira em 4h com retenção de 24h;
   * não ganha o prazo inteiro de novo).
   * As mesmas regras de privacidade da ingestão ao vivo valem aqui (ingestParsed): conversas
   * bloqueadas ou não liberadas são registradas, mas suas mensagens não entram no cache e não
   * guardam a referência persistida (que só vale para conversas liberadas).
   * Lotes sem nenhuma mensagem ancorável (undecryptable, "[mensagem apagada]" ou
   * "[mensagem não descriptografada...") não persistem âncora.
   * O conteúdo das mensagens vai apenas para o cache efêmero em memória, criptografado; no banco
   * ficam só os metadados de conversa (JID criptografado, nome, última atividade) e a referência
   * técnica cifrada das conversas liberadas, como no ao vivo.
   */
  async ingestHistorySyncEvent(userId: string, event: Record<string, unknown>, nowMs = Date.now()): Promise<HistorySyncResult> {
    return this.withUserQueue(userId, async () => {
      const result = await this.ingestHistorySyncLocked(userId, event, nowMs);
      await this.flushPendingTagAliasesQuietly(userId);
      return result;
    });
  }

  private async ingestHistorySyncLocked(userId: string, event: Record<string, unknown>, nowMs: number): Promise<HistorySyncResult> {
    const result: HistorySyncResult = { parsed: 0, stored: 0, skippedOld: 0 };
    const user = await this.getUser(userId);
    if (!user) return result;
    const hours = normalizeRetentionHours(user.retention_hours);
    const oldestAllowedMs = nowMs - hours * HOUR_MS;
    const { messages, conversations, lidToPhone, pushNames, syncType } = parseHistorySyncEvent(event, nowMs);
    // Aprendizado em memória temporária do lote, sem API e sem persistir no banco.
    for (const [lid, phone] of lidToPhone) this.identity.rememberPair(userId, lid, phone);
    for (const conversation of conversations) {
      if (!conversation.isGroup && conversation.altChatJid) {
        this.identity.rememberPair(userId, conversation.chatJid, conversation.altChatJid);
      }
    }
    for (const [jid, name] of pushNames) {
      this.identity.rememberName(userId, jid, name, NAME_RANK_PUSH_AGENDA);
    }
    // Só lotes ON_DEMAND (resposta a um pedido nosso) podem trazer mensagens além da retenção.
    const isOnDemandBatch = syncType != null && (/ON_DEMAND/i.test(syncType) || syncType === "6");
    result.parsed = messages.length;
    // Edições/revogações são ações: não entram nas âncoras nem no upsert de conversa.
    const actionMessages = messages.filter((m) => this.isActionMessage(m));
    const contentMessages = messages.filter((m) => !this.isActionMessage(m));
    // Conversas 1:1 podem estar salvas pelo telefone ou pelo @lid. Um bloqueio em qualquer um
    // dos dois identificadores vale para a mesma pessoa.
    const phoneToLid = new Map<string, string>();
    for (const [lid, phone] of lidToPhone) phoneToLid.set(phone, lid);

    const altOf = (chatJid: string, list: typeof messages): string | null =>
      list[0]!.isGroup
        ? null
        : list.map((m) => m.altChatJid).find((jid) => Boolean(jid))
          ?? (isLidJid(chatJid) ? lidToPhone.get(chatJid) ?? null : phoneToLid.get(chatJid) ?? null);

    // Âncoras técnicas das conversas do lote (inclusive bloqueadas em memória temporária e
    // mensagens antigas): só ID + direção + horário, nunca conteúdo. A referência persistida
    // no banco só vale para conversas liberadas. Lotes sem mensagem ancorável não geram âncora.
    const allByChat = new Map<string, typeof messages>();
    for (const message of contentMessages) {
      const list = allByChat.get(message.chatJid);
      if (list) list.push(message);
      else allByChat.set(message.chatJid, [message]);
    }
    for (const [chatJid, list] of allByChat) {
      const anchorable = list.filter(
        (m) => !m.undecryptable && m.text !== "[mensagem apagada]" && !m.text.startsWith("[mensagem não descriptografada"),
      );
      if (anchorable.length === 0) continue;
      const newest = anchorable.reduce((a, b) => (b.sentAt.getTime() > a.sentAt.getTime() ? b : a));
      const newestSenderJid = newest.senderJid?.trim();
      const anchor: TechnicalAnchor = {
        waId: newest.waId,
        fromMe: newest.fromMe,
        sentAtMs: newest.sentAt.getTime(),
        ...(newestSenderJid ? { senderJid: newestSenderJid } : {}),
      };
      const alt = altOf(chatJid, list);
      await this.rememberAnchor(userId, user, chatJid, anchor, alt);
      if (alt) await this.rememberAnchor(userId, user, alt, anchor, chatJid);
      // Lote de reconexão/pareamento além da retenção: a mensagem mais nova vira a âncora,
      // mas o conteúdo seria descartado e sync_chat_history (que busca anteriores à âncora)
      // nunca a alcançaria. Guarda só essa mensagem por 1h no cache, sem criar conversa.
      if (!isOnDemandBatch && newest.sentAt.getTime() < oldestAllowedMs) {
        try {
          await this.storeReconnectOlderNewest(userId, user, chatJid, alt, newest, nowMs);
        } catch {
          // Cache auxiliar: uma falha não interrompe a ingestão do lote.
        }
      }
    }

    const requests = this.activeOnDemandRequests(userId, nowMs);
    const touched = new Set<OnDemandRequest>();

    // Agrupa por conversa para registrar cada conversa uma única vez (evita consultas repetidas).
    const byChat = new Map<string, Array<{ message: (typeof messages)[number]; older: boolean }>>();
    for (const message of contentMessages) {
      let older = false;
      if (message.sentAt.getTime() < oldestAllowedMs) {
        // Além da retenção: só entra se houver pedido explícito de sync_chat_history para esta conversa.
        const alt = message.altChatJid;
        const match = requests.find(
          (r) => isOnDemandBatch && r.allowOlderThanRetention && this.requestMatchesChat(r, message.chatJid, alt),
        );
        if (!match) {
          result.skippedOld += 1;
          continue;
        }
        older = true;
      }
      const list = byChat.get(message.chatJid);
      if (list) list.push({ message, older });
      else byChat.set(message.chatJid, [{ message, older }]);
    }

    for (const [chatJid, items] of byChat) {
      try {
        items.sort((a, b) => a.message.sentAt.getTime() - b.message.sentAt.getTime());
        const chatMessages = items.map((i) => i.message);
        const latest = chatMessages[chatMessages.length - 1]!;
        const isGroup = latest.isGroup;
        const chatName = chatMessages.map((m) => m.chatName).find((name) => Boolean(name)) ?? null;
        if (isGroup || chatName) {
          // Grupos não recebem nome pelo ingestParsed; conversas 1:1 só quando o HistorySync traz o nome.
          await this.upsertChat(userId, { jid: chatJid, isGroup, name: chatName ?? undefined, at: latest.sentAt });
        }
        const altChatJid = altOf(chatJid, chatMessages);
        const altChat = altChatJid ? await this.getChat(userId, altChatJid) : null;
        const altReadable = !altChat
          || canRead(user.permission_mode, { jid: altChat.jid, isGroup: altChat.is_group, permission: altChat.permission });
        const chatRequests = requests.filter((r) => this.requestMatchesChat(r, chatJid, altChatJid));
        for (const r of chatRequests) touched.add(r);
        // Detecção de lacuna: se o lote todo veio bem mais antigo que a âncora usada e não há
        // mensagem real no cache entre o lote e a âncora, avisa o agente e guarda a âncora
        // original em memória temporária para a próxima chamada não pular o intervalo.
        if (isOnDemandBatch && chatMessages.length > 0) {
          const batchNewestMs = latest.sentAt.getTime();
          const chatHash = this.jidHash(chatJid);
          const gapHashes = new Set<string>(this.actionChatHashes(chatJid, altChatJid));
          for (const r of chatRequests) {
            gapHashes.add(this.jidHash(r.chatJid));
            if (r.altChatJid) gapHashes.add(this.jidHash(r.altChatJid));
          }
          for (const r of chatRequests) {
            if (!r.anchor || r.anchor.sentAtMs <= 0) continue;
            if (batchNewestMs >= r.anchor.sentAtMs - SYNC_GAP_THRESHOLD_MS) continue;
            const hasBetween = await this.hasRealContentBetween(
              userId,
              [chatHash, ...gapHashes],
              batchNewestMs,
              r.anchor.sentAtMs,
              hours,
            );
            if (hasBetween) continue;
            r.gapDetected = true;
            r.gapNote = SYNC_GAP_NOTE;
            // Grava pelo JID do lote e pelo alias @lid/telefone (e pelo JID do pedido) para
            // reutilizar a âncora mesmo quando o próximo lote/pedido usar o outro identificador.
            this.rememberGapAnchor(userId, [...gapHashes], r.anchor, r.anchorSource, batchNewestMs, nowMs, hours * HOUR_MS);
          }
        }
        const seen = new Set<string>();
        for (const { message, older } of items) {
          if (seen.has(message.waId)) continue;
          seen.add(message.waId);
          // Mensagem que o usuário apagou do cache (ou que saiu ao reduzir a retenção) não volta por um lote atrasado/reenviado.
          if (this.wasErased(userId, chatJid, altChatJid, message.waId, nowMs)) continue;
          try {
            // ingestParsed aplica upsert, permissões (canRead), retenção, criptografia,
            // dedupe por waId e limite por conversa, exatamente como a mensagem ao vivo.
            // Mesma pessoa bloqueada/não liberada sob o outro identificador: não guarda a mensagem.
            if (!altReadable) {
              await this.upsertChat(userId, { jid: chatJid, isGroup, at: message.sentAt });
              continue;
            }
            if (older) {
              if (await this.storeOlderOnDemand(userId, user, message, nowMs)) {
                result.stored += 1;
                for (const r of chatRequests) {
                  r.imported += 1;
                  r.importedOlder += 1;
                }
              }
              continue;
            }
            const chatHash = this.jidHash(chatJid);
            const existed = Boolean(await this.messages.get(userId, chatHash, message.waId));
            await this.ingestParsedCore(userId, message);
            if (!existed && chatRequests.length > 0 && (await this.messages.get(userId, chatHash, message.waId))) {
              for (const r of chatRequests) r.imported += 1;
            }
          } catch {
            // Uma mensagem com erro não interrompe o restante do lote.
          }
        }
        // O upsert das mensagens pode ter trocado o nome da conversa pelo PushName; o nome do
        // HistorySync (agenda/assunto) prevalece quando existe.
        if (chatName && sanitizeChatName(chatName)) {
          await this.upsertChat(userId, { jid: chatJid, isGroup, name: chatName });
        }
      } catch {
        // Uma conversa com erro não interrompe o restante do lote.
      }
    }
    // Ações (edição/revogação) do lote são aplicadas depois das mensagens normais, sem
    // upsertChat, sem âncora e sem alterar preview/last_message_at.
    for (const action of actionMessages) {
      try {
        await this.ingestParsedCore(userId, action);
      } catch {
        // Uma ação com erro não interrompe o restante do lote.
      }
    }

    // Atualiza last_message_at pelo maior entre a mensagem mais nova do lote (inclusive
    // mensagens antigas puladas pela retenção) e o metadado de última atividade da conversa.
    // Só atualiza conversas que já existem: metadado isolado nunca cria conversa nova.
    const activityByChat = new Map<string, {
      chatJid: string;
      altChatJid: string | null;
      isGroup: boolean;
      name: string | null;
      lastActivityMs: number | null;
    }>();
    const mergeActivity = (input: {
      chatJid: string;
      altChatJid: string | null;
      isGroup: boolean;
      name: string | null;
      lastActivityMs: number | null;
    }): void => {
      if (isBroadcastJid(input.chatJid)) return;
      const current = activityByChat.get(input.chatJid);
      if (!current) {
        activityByChat.set(input.chatJid, { ...input });
        return;
      }
      if (!current.altChatJid && input.altChatJid) current.altChatJid = input.altChatJid;
      if (!current.name && input.name) current.name = input.name;
      if (
        input.lastActivityMs != null &&
        (current.lastActivityMs == null || input.lastActivityMs > current.lastActivityMs)
      ) {
        current.lastActivityMs = input.lastActivityMs;
      }
    };
    for (const conversation of conversations) {
      mergeActivity(conversation);
    }
    for (const [chatJid, list] of allByChat) {
      const newest = list.reduce((a, b) => (b.sentAt.getTime() > a.sentAt.getTime() ? b : a));
      mergeActivity({
        chatJid,
        altChatJid: altOf(chatJid, list),
        isGroup: list[0]!.isGroup,
        name: list.map((m) => m.chatName).find((name) => Boolean(name)) ?? null,
        lastActivityMs: newest.sentAt.getTime(),
      });
    }
    for (const activity of activityByChat.values()) {
      try {
        const at = activity.lastActivityMs != null ? new Date(activity.lastActivityMs) : undefined;
        const targets = activity.altChatJid ? [activity.chatJid, activity.altChatJid] : [activity.chatJid];
        for (const jid of targets) {
          const existing = await this.getChat(userId, jid);
          if (!existing) continue;
          await this.upsertChat(userId, {
            jid,
            isGroup: activity.isGroup,
            name: jid === activity.chatJid ? activity.name ?? undefined : undefined,
            at,
          });
        }
      } catch {
        // Metadado de atividade é auxiliar: uma falha não interrompe o restante do lote.
      }
    }

    // Só um lote ON_DEMAND encerra a espera (um HistorySync de pareamento concorrente não conta).
    if (isOnDemandBatch) {
      for (const [chatJid, list] of allByChat) {
        for (const r of requests) {
          if (this.requestMatchesChat(r, chatJid, altOf(chatJid, list))) touched.add(r);
        }
      }
      // Lote ON_DEMAND sem mensagens reconhecidas: encerra as esperas pendentes da conta.
      if (allByChat.size === 0) for (const r of requests) touched.add(r);
    }
    for (const r of touched) this.settleOnDemandRequest(r);
    return result;
  }

  // -------------------------------------------------------------------------
  // Âncoras técnicas e HistorySync sob demanda
  // -------------------------------------------------------------------------

  /** Contas/conversas que receberam mensagens antigas sob demanda (até expirarem). Só em memória. */
  private readonly onDemandChats = new Map<string, Map<string, number>>();

  private perChatCap(hours: RetentionHours, userId: string, chatHash?: string): number {
    const chats = this.onDemandChats.get(userId);
    let onDemand = false;
    if (chats) {
      const now = Date.now();
      for (const [hash, until] of chats) if (until <= now) chats.delete(hash);
      if (chats.size === 0) {
        this.onDemandChats.delete(userId);
      } else {
        onDemand = chatHash === undefined || chats.has(chatHash);
      }
    }
    return messageCapForRetention(
      this.config.messageCachePerChatCap,
      hours,
      onDemand ? ON_DEMAND_EXTRA_CAP : 0,
    );
  }

  /** Esquece pedidos sob demanda, marcas de sincronização e o diretório de identidade em memória. */
  clearOnDemandState(userId: string): void {
    this.onDemandRequests.delete(userId);
    this.onDemandChats.delete(userId);
    this.gapAnchors.delete(userId);
    this.pendingUnavailable.delete(userId);
    this.unavailableQuota.delete(userId);
    this.clearIdentityState(userId);
  }

  private clearIdentityState(userId: string): void {
    this.identity.forgetUser(userId);
    this.identityContactsSyncedAt.delete(userId);
    this.identityContactsRetryAt.delete(userId);
    this.identityGroupInfoTimes.delete(userId);
    for (const key of [...this.identityGroupInfoFailedAt.keys()]) {
      if (key.startsWith(`${userId}|`)) this.identityGroupInfoFailedAt.delete(key);
    }
    for (const key of [...this.identityInFlight.keys()]) {
      if (
        key === `identity:contacts:${userId}` ||
        key === `identity:owner:${userId}` ||
        key === `identity:lids:${userId}` ||
        key.startsWith(`identity:group:${userId}:`)
      ) {
        this.identityInFlight.delete(key);
      }
    }
  }

  private async learnFromParsed(userId: string, parsed: ParsedMessage): Promise<void> {
    if (parsed.senderAltJid) this.identity.rememberPair(userId, parsed.senderJid, parsed.senderAltJid);
    if (!parsed.isGroup && parsed.altChatJid) {
      this.identity.rememberPair(userId, parsed.chatJid, parsed.altChatJid);
    }
    this.identity.rememberPhone(userId, parsed.senderJid);
    this.identity.rememberPhone(userId, parsed.senderAltJid);
    this.identity.rememberPhone(userId, parsed.chatJid);
    this.identity.rememberPhone(userId, parsed.altChatJid);
    for (const mentionJid of parsed.mentionJids ?? []) this.identity.rememberPhone(userId, mentionJid);
    if (!parsed.fromMe && parsed.senderName) {
      this.identity.rememberName(userId, parsed.senderJid, parsed.senderName, NAME_RANK_PUSH_MESSAGE);
      if (parsed.senderAltJid) {
        this.identity.rememberName(userId, parsed.senderAltJid, parsed.senderName, NAME_RANK_PUSH_MESSAGE);
      }
    }
  }

  private anchorTtlMs(user: UserRow): number {
    return normalizeRetentionHours(user.retention_hours) * HOUR_MS;
  }

  /**
   * Guarda só { waId, fromMe, sentAtMs } em memória temporária (validade = retenção do usuário:
   * 1h, 6h, 24h, 3 dias/72h, 5 dias/120h ou 7 dias/168h) e, para conversas legíveis, a mesma referência criptografada no Postgres.
   * Conversas bloqueadas/não legíveis nunca guardam a referência persistida (e a coluna é limpa).
   */
  private async rememberAnchor(
    userId: string,
    user: UserRow,
    chatJid: string,
    anchor: TechnicalAnchor,
    altChatJid?: string | null,
  ): Promise<void> {
    if (!anchor.waId || !Number.isFinite(anchor.sentAtMs)) return;
    try {
      await this.messages.putAnchor(userId, this.jidHash(chatJid), anchor, Date.now() + this.anchorTtlMs(user));
    } catch {
      // Âncora é auxiliar: uma falha nunca interrompe a ingestão.
    }
    try {
      await this.writePersistedAnchor(userId, chatJid, anchor, altChatJid);
    } catch {
      // Persistência da âncora é auxiliar: uma falha nunca interrompe a ingestão.
    }
  }

  private rememberGapAnchor(
    userId: string,
    chatHashes: string[],
    anchor: TechnicalAnchor,
    source: SyncAnchor["source"],
    oldBoundaryMs: number,
    nowMs: number,
    ttlMs: number,
  ): void {
    if (!anchor.waId || !Number.isFinite(anchor.sentAtMs)) return;
    const hashes = Array.from(new Set(chatHashes.filter((hash) => Boolean(hash))));
    if (hashes.length === 0) return;
    let chats = this.gapAnchors.get(userId);
    if (!chats) {
      chats = new Map();
      this.gapAnchors.set(userId, chats);
    }
    const state: GapAnchorState = {
      anchor: {
        waId: anchor.waId,
        fromMe: anchor.fromMe,
        sentAtMs: anchor.sentAtMs,
        ...(anchor.senderJid ? { senderJid: anchor.senderJid } : {}),
      },
      source,
      oldBoundaryMs,
      expiresAtMs: nowMs + ttlMs,
      chatHashes: hashes,
    };
    for (const hash of hashes) chats.set(hash, state);
  }

  private getGapAnchor(userId: string, chatHashes: string[], nowMs = Date.now()): GapAnchorState | null {
    const chats = this.gapAnchors.get(userId);
    if (!chats) return null;
    for (const [hash, state] of chats) {
      if (state.expiresAtMs <= nowMs) chats.delete(hash);
    }
    if (chats.size === 0) {
      this.gapAnchors.delete(userId);
      return null;
    }
    for (const hash of chatHashes) {
      const state = chats.get(hash);
      if (state) return state;
    }
    return null;
  }

  private clearGapAnchor(userId: string, state: GapAnchorState): void {
    const chats = this.gapAnchors.get(userId);
    if (!chats) return;
    for (const [hash, current] of chats) {
      if (current === state) chats.delete(hash);
    }
    if (chats.size === 0) this.gapAnchors.delete(userId);
  }

  /** Existe mensagem real (âncora válida) no cache estritamente entre os dois horários? */
  private async hasRealContentBetween(
    userId: string,
    chatHashes: string[],
    afterMs: number,
    beforeMs: number,
    hours: RetentionHours,
  ): Promise<boolean> {
    if (beforeMs <= afterMs) return false;
    for (const chatHash of Array.from(new Set(chatHashes))) {
      const entries = await this.messages.listChat(userId, chatHash, this.perChatCap(hours, userId, chatHash));
      for (const entry of entries) {
        if (entry.sentAtMs <= afterMs || entry.sentAtMs >= beforeMs) continue;
        const decoded = this.decode(entry);
        if (decoded && this.isAnchorableMessage(decoded)) return true;
      }
    }
    return false;
  }

  private activeOnDemandRequests(userId: string, nowMs: number): OnDemandRequest[] {
    const list = this.onDemandRequests.get(userId);
    if (!list) return [];
    const alive = list.filter((r) => r.expiresAtMs > nowMs);
    if (alive.length === 0) this.onDemandRequests.delete(userId);
    else if (alive.length !== list.length) this.onDemandRequests.set(userId, alive);
    return alive;
  }

  private requestMatchesChat(request: OnDemandRequest, chatJid: string, altChatJid: string | null): boolean {
    const ids = new Set([request.chatJid, request.altChatJid].filter((v): v is string => Boolean(v)));
    return ids.has(chatJid) || Boolean(altChatJid && ids.has(altChatJid));
  }

  private settleOnDemandRequest(request: OnDemandRequest): void {
    request.arrived = true;
    const waiters = request.waiters.splice(0);
    for (const wake of waiters) wake();
  }

  private registerOnDemandRequest(
    userId: string,
    chatJid: string,
    altChatJid: string | null,
    allowOlderThanRetention: boolean,
    anchor: SyncAnchor,
  ): OnDemandRequest {
    const request: OnDemandRequest = {
      chatJid,
      altChatJid,
      allowOlderThanRetention,
      expiresAtMs: Date.now() + ON_DEMAND_REQUEST_TTL_MS,
      arrived: false,
      imported: 0,
      importedOlder: 0,
      waiters: [],
      anchor: {
        waId: anchor.waId,
        fromMe: anchor.fromMe,
        sentAtMs: anchor.sentAtMs,
        ...(anchor.senderJid ? { senderJid: anchor.senderJid } : {}),
      },
      anchorSource: anchor.source,
      gapDetected: false,
      gapNote: null,
    };
    const list = this.activeOnDemandRequests(userId, Date.now());
    list.push(request);
    this.onDemandRequests.set(userId, list);
    return request;
  }

  private removeOnDemandRequest(userId: string, request: OnDemandRequest): void {
    const list = this.onDemandRequests.get(userId);
    if (!list) return;
    const next = list.filter((r) => r !== request);
    if (next.length === 0) this.onDemandRequests.delete(userId);
    else this.onDemandRequests.set(userId, next);
  }

  private waitForOnDemand(request: OnDemandRequest, timeoutMs: number): Promise<boolean> {
    if (request.arrived) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(request.arrived), timeoutMs);
      request.waiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * Mensagem mais nova (e ancorável) de um lote de reconexão/pareamento além da retenção:
   * guarda só ela, criptografada, por 1h, se for estritamente mais nova que o cache vivo
   * da conversa e do alias e se a conversa/alias existentes forem legíveis. Nunca cria
   * conversa nem marca onDemandChats (o cap extra vale só para esta gravação).
   */
  private async storeReconnectOlderNewest(
    userId: string,
    user: UserRow,
    chatJid: string,
    altChatJid: string | null,
    message: ParsedMessage,
    nowMs: number,
  ): Promise<boolean> {
    const related = this.relatedChatJids(userId, chatJid, altChatJid);
    if (related.some((jid) => this.wasErased(userId, jid, null, message.waId, nowMs))) return false;
    for (const jid of related) {
      const chat = await this.getChat(userId, jid);
      if (!chat) continue;
      if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
        return false;
      }
    }
    const sentAtMs = message.sentAt.getTime();
    const hours = normalizeRetentionHours(user.retention_hours);
    for (const jid of related) {
      const chatHash = this.jidHash(jid);
      const entries = await this.messages.listChat(userId, chatHash, this.perChatCap(hours, userId, chatHash));
      if (entries.length > 0 && entries[0]!.sentAtMs >= sentAtMs) return false;
    }
    const expiresAtMs = nowMs + ON_DEMAND_OLDER_TTL_MS;
    const payload = this.buildPayload(
      message,
      message.chatJid,
      message.sentAt.toISOString(),
      new Date(expiresAtMs).toISOString(),
    );
    return this.messages.put(
      {
        userId,
        chatHash: this.jidHash(message.chatJid),
        waId: message.waId,
        payload: encryptText(this.key, JSON.stringify(payload)),
        sentAtMs,
        expiresAtMs,
      },
      messageCapForRetention(this.config.messageCachePerChatCap, hours, ON_DEMAND_EXTRA_CAP),
    );
  }

  /**
   * Mensagem além da retenção trazida por sync_chat_history: só para conversa liberada,
   * criptografada, em memória, expirando 1h após a importação.
   */
  private async storeOlderOnDemand(
    userId: string,
    user: UserRow,
    message: ParsedMessage,
    nowMs: number,
  ): Promise<boolean> {
    const chat = await this.getChat(userId, message.chatJid);
    if (!chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return false;
    }
    await this.learnFromParsed(userId, message);
    const expiresAtMs = nowMs + ON_DEMAND_OLDER_TTL_MS;
    const chatHashForCap = this.jidHash(message.chatJid);
    const marked = this.onDemandChats.get(userId) ?? new Map<string, number>();
    marked.set(chatHashForCap, Math.max(marked.get(chatHashForCap) ?? 0, expiresAtMs));
    this.onDemandChats.set(userId, marked);
    const payload = this.buildPayload(
      message,
      message.chatJid,
      message.sentAt.toISOString(),
      new Date(expiresAtMs).toISOString(),
    );
    const hours = normalizeRetentionHours(user.retention_hours);
    return this.messages.put(
      {
        userId,
        chatHash: this.jidHash(message.chatJid),
        waId: message.waId,
        payload: encryptText(this.key, JSON.stringify(payload)),
        sentAtMs: message.sentAt.getTime(),
        expiresAtMs,
      },
      // Margem extra fixa sobre o cap escalado: as mensagens antigas são as mais velhas da
      // conversa e não podem ser descartadas pelo limite por conversa logo ao entrar.
      messageCapForRetention(this.config.messageCachePerChatCap, hours, ON_DEMAND_EXTRA_CAP),
    );
  }

  private async readPendingAnchorsForHashes(userId: string, hashes: string[]): Promise<TechnicalAnchor[]> {
    const unique = Array.from(new Set(hashes)).sort();
    if (unique.length === 0) return [];
    try {
      const placeholders = unique.map((_, i) => `$${i + 2}`).join(", ");
      const result = await this.db.query<PendingAnchorRow>(
        `SELECT anchor_enc FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash IN (${placeholders})`,
        [userId, ...unique],
      );
      return result.rows
        .map((row) => this.parsePersistedAnchor(row.anchor_enc))
        .filter((anchor): anchor is TechnicalAnchor => anchor !== null);
    } catch {
      return [];
    }
  }

  private async listRelatedEntries(userId: string, hashes: string[], hours: RetentionHours): Promise<CachedEntry[]> {
    const seen = new Set<string>();
    const entries: CachedEntry[] = [];
    for (const hash of hashes) {
      const list = await this.messages.listChat(userId, hash, this.perChatCap(hours, userId, hash));
      for (const entry of list) {
        const key = `${entry.chatHash}:${entry.waId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(entry);
      }
    }
    return entries.sort((a, b) => b.sentAtMs - a.sentAtMs);
  }

  /**
   * Âncora técnica mais recente entre cache, banco e pendentes, considerando todos os
   * aliases @lid/telefone conhecidos. A referência do banco só é considerada quando a
   * conversa (e os aliases existentes) estão legíveis; âncoras que apontam para entradas
   * não ancoráveis no cache (revogada, cópia editada etc.) são ignoradas.
   */
  private async newestTechnicalAnchorForChat(userId: string, chatJid: string): Promise<TechnicalAnchor | null> {
    try {
      const user = await this.getUser(userId);
      if (!user) return null;
      const normalizedChat = normalizeChatJid(chatJid) || chatJid;
      const related = this.relatedChatJids(userId, chatJid);
      const hashes = Array.from(new Set(related.map((jid) => this.jidHash(jid))));
      const current = await this.getChat(userId, chatJid);
      let persistedAllowed = Boolean(
        current && canRead(user.permission_mode, { jid: current.jid, isGroup: current.is_group, permission: current.permission }),
      );
      if (persistedAllowed) {
        for (const jid of related) {
          if (jid === normalizedChat) continue;
          const row = await this.getChat(userId, jid);
          if (row && !canRead(user.permission_mode, { jid: row.jid, isGroup: row.is_group, permission: row.permission })) {
            persistedAllowed = false;
            break;
          }
        }
      }
      const redisAnchors = await Promise.all(hashes.map((hash) => this.readRedisAnchor(userId, hash)));
      const persistedAnchors = persistedAllowed
        ? await Promise.all(hashes.map((hash) => this.readPersistedAnchor(userId, hash)))
        : [];
      const pendingAnchors = persistedAllowed ? await this.readPendingAnchorsForHashes(userId, hashes) : [];
      const rawCandidates = [...redisAnchors, ...persistedAnchors, ...pendingAnchors];
      const candidates: Array<TechnicalAnchor | null> = [];
      for (const candidate of rawCandidates) {
        if (!candidate) continue;
        let invalid = false;
        for (const hash of hashes) {
          let entry: CachedEntry | null = null;
          try {
            entry = await this.messages.get(userId, hash, candidate.waId);
          } catch {
            entry = null;
          }
          if (!entry) continue;
          const decoded = this.decode(entry);
          if (decoded && !this.isAnchorableMessage(decoded)) {
            invalid = true;
            break;
          }
        }
        if (!invalid) candidates.push(candidate);
      }
      return this.newestAnchor(candidates);
    } catch {
      return null;
    }
  }

  /**
   * Âncora para pedir histórico: a mensagem mais antiga viva no cache da conversa
   * (para paginar para trás) ou, se o cache estiver vazio (ex.: conversa recém-liberada),
   * a âncora técnica mais recente entre cache e banco (todos os aliases conhecidos).
   */
  async findSyncAnchor(userId: string, chatJid: string): Promise<SyncAnchor | null> {
    await this.reconcilePendingAnchors(userId, [chatJid]);
    const user = await this.getUser(userId);
    const hours = normalizeRetentionHours(user?.retention_hours);
    const related = this.relatedChatJids(userId, chatJid);
    const hashes = Array.from(new Set(related.map((jid) => this.jidHash(jid))));
    const entries = await this.listRelatedEntries(userId, hashes, hours);
    // listChat devolve do mais novo para o mais antigo: percorre de trás para frente
    // procurando a mensagem real de conteúdo mais antiga. Entradas antigas gravadas como
    // kind "other"/"[mensagem]" (reações/edições antigas) só são usadas se não houver alternativa.
    let fallback: SyncAnchor | null = null;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      const decoded = this.decode(entry);
      if (!decoded) continue;
      const candidate: SyncAnchor = {
        waId: decoded.waId,
        fromMe: decoded.fromMe,
        sentAtMs: entry.sentAtMs,
        ...(decoded.senderJid ? { senderJid: decoded.senderJid } : {}),
        source: "cache",
      };
      if (this.isAnchorableMessage(decoded)) return candidate;
      // Cópias criadas por edição sem original e mensagens apagadas nunca viram âncora;
      // apenas o placeholder legado de reação/edição serve de último recurso.
      if (this.isFallbackAnchorMessage(decoded) && !fallback) fallback = candidate;
    }
    if (fallback) return fallback;
    const technical = await this.newestTechnicalAnchorForChat(userId, chatJid);
    return technical ? { ...technical, source: "anchor" } : null;
  }

  /**
   * Âncora para o botão "Sincronizar histórico agora": a mensagem mais recente conhecida
   * (âncora técnica mais recente entre cache e banco ou a mais nova do cache), para trazer
   * as mensagens recentes anteriores a ela.
   */
  async findRecentSyncAnchor(userId: string, chatJid: string): Promise<SyncAnchor | null> {
    await this.reconcilePendingAnchors(userId, [chatJid]);
    const user = await this.getUser(userId);
    const hours = normalizeRetentionHours(user?.retention_hours);
    const related = this.relatedChatJids(userId, chatJid);
    const hashes = Array.from(new Set(related.map((jid) => this.jidHash(jid))));
    const entries = await this.listRelatedEntries(userId, hashes, hours);
    const technical = await this.newestTechnicalAnchorForChat(userId, chatJid);
    // listChat devolve do mais novo para o mais antigo. Ignora placeholders de reação/edição
    // antigos e mensagens apagadas quando há uma mensagem real alternativa, como findSyncAnchor.
    let candidate: SyncAnchor | null = null;
    let fallback: SyncAnchor | null = null;
    let technicalIsPlaceholder = false;
    for (const entry of entries) {
      const decoded = this.decode(entry);
      if (!decoded) continue;
      const current: SyncAnchor = {
        waId: decoded.waId,
        fromMe: decoded.fromMe,
        sentAtMs: entry.sentAtMs,
        ...(decoded.senderJid ? { senderJid: decoded.senderJid } : {}),
        source: "cache",
      };
      if (technical && entry.waId === technical.waId && !this.isAnchorableMessage(decoded)) {
        technicalIsPlaceholder = true;
      }
      if (!candidate && this.isAnchorableMessage(decoded)) candidate = current;
      if (!fallback && this.isFallbackAnchorMessage(decoded)) fallback = current;
    }
    const chosen = candidate ?? fallback;
    if (chosen) {
      if (!technical || technicalIsPlaceholder || chosen.sentAtMs >= technical.sentAtMs) return chosen;
      return { ...technical, source: "anchor" };
    }
    if (!technicalIsPlaceholder && technical) return { ...technical, source: "anchor" };
    return null;
  }

  private async connectedToken(userId: string): Promise<string | null> {
    const account = await this.getAccount(userId);
    if (!account || account.status !== "connected") return null;
    try {
      return this.accountToken(account);
    } catch {
      return null;
    }
  }

  private requestFor(chatJid: string, anchor: TechnicalAnchor, count: number) {
    return {
      chatJid,
      count,
      oldestMsgId: anchor.waId,
      oldestMsgFromMe: anchor.fromMe,
      oldestMsgTimestampMs: anchor.sentAtMs,
    };
  }

  /**
   * Botão "Sincronizar histórico agora": pede ao celular as mensagens anteriores à âncora
   * das conversas liberadas mais recentes que tenham âncora (até SYNC_BUTTON_MAX_CHATS).
   * Respeita a retenção do usuário (allowOlderThanRetention = false).
   */
  async requestRecentHistorySync(userId: string): Promise<RecentSyncResult> {
    const token = await this.connectedToken(userId);
    if (!token) return { status: "disconnected" };
    const user = await this.getUser(userId);
    if (!user) return { status: "disconnected" };
    const chats = await this.listRecentChats(userId, 500);
    const targets: Array<{ jid: string; anchor: SyncAnchor }> = [];
    for (const chat of chats) {
      if (targets.length >= SYNC_BUTTON_MAX_CHATS) break;
      if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) continue;
      const anchor = await this.findRecentSyncAnchor(userId, chat.jid);
      if (anchor) targets.push({ jid: chat.jid, anchor });
    }
    if (targets.length === 0) return { status: "no_anchor", requested: 0 };
    let requested = 0;
    let failed = 0;
    for (const [i, target] of targets.entries()) {
      this.registerOnDemandRequest(userId, target.jid, null, false, target.anchor);
      try {
        await this.wuzapi.requestHistorySync(token, this.requestFor(target.jid, target.anchor, 50));
        requested += 1;
      } catch {
        failed += 1;
      }
      if (i < targets.length - 1) await new Promise((resolve) => setTimeout(resolve, SYNC_BUTTON_SPACING_MS));
    }
    return { status: "requested", requested, failed };
  }

  /**
   * Possível lacuna recente: chats.last_message_at da conversa (ou do alias @lid/telefone
   * conhecido) é mais novo que a mensagem mais nova disponível (cache vivo, incluindo
   * mensagens antigas trazidas sob demanda, ou âncora técnica/persistida). Conversas
   * bloqueadas nunca sinalizam lacuna.
   */
  async recentHistoryGap(
    userId: string,
    chatJid: string,
    known?: { user?: UserRow; chat?: ChatRow },
  ): Promise<{ suspected: boolean; note: string | null }> {
    try {
      const user = known?.user ?? (await this.getUser(userId));
      const chat = known?.chat ?? (user ? await this.getChat(userId, chatJid) : null);
      if (!user || !chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
        return { suspected: false, note: null };
      }
      const related = this.relatedChatJids(userId, chat.jid);
      let lastActivityMs: number | null = null;
      let newestKnownMs: number | null = null;
      for (const jid of related) {
        const row = await this.getChat(userId, jid);
        if (row) {
          if (!canRead(user.permission_mode, { jid: row.jid, isGroup: row.is_group, permission: row.permission })) {
            return { suspected: false, note: null };
          }
          const lastMs = row.last_message_at ? new Date(row.last_message_at).getTime() : NaN;
          if (Number.isFinite(lastMs)) lastActivityMs = Math.max(lastActivityMs ?? lastMs, lastMs);
        }
        const hash = this.jidHash(jid);
        // Só a mensagem mais recente importa; listChat compensa membros órfãos do índice.
        const entries = await this.messages.listChat(userId, hash, 1);
        for (const entry of entries) {
          if (Number.isFinite(entry.sentAtMs)) {
            newestKnownMs = Math.max(newestKnownMs ?? entry.sentAtMs, entry.sentAtMs);
          }
        }
        const technical = await this.messages.getAnchor(userId, hash);
        if (technical && Number.isFinite(technical.sentAtMs)) {
          newestKnownMs = Math.max(newestKnownMs ?? technical.sentAtMs, technical.sentAtMs);
        }
        const persisted = await this.readPersistedAnchor(userId, hash);
        if (persisted && Number.isFinite(persisted.sentAtMs)) {
          newestKnownMs = Math.max(newestKnownMs ?? persisted.sentAtMs, persisted.sentAtMs);
        }
      }
      if (lastActivityMs == null || newestKnownMs == null) return { suspected: false, note: null };
      if (lastActivityMs <= newestKnownMs + RECENT_GAP_TOLERANCE_MS) return { suspected: false, note: null };
      return { suspected: true, note: RECENT_GAP_NOTE };
    } catch {
      return { suspected: false, note: null };
    }
  }

  private activePendingUnavailable(userId: string, nowMs: number): PendingUnavailableRequest[] {
    const list = this.pendingUnavailable.get(userId);
    if (!list) return [];
    const alive = list.filter((pending) => pending.expiresAtMs > nowMs);
    if (alive.length === 0) this.pendingUnavailable.delete(userId);
    else if (alive.length !== list.length) this.pendingUnavailable.set(userId, alive);
    return alive;
  }

  private registerPendingUnavailable(
    userId: string,
    input: {
      chatJid: string;
      aliases: string[];
      waId: string;
      senderJid: string;
      alternateSenderJid: string | null;
      nowMs: number;
    },
  ): PendingUnavailableRequest {
    const pending: PendingUnavailableRequest = {
      requestIds: [],
      chatJid: input.chatJid,
      aliases: input.aliases,
      waId: input.waId,
      senderJid: input.senderJid,
      alternateSenderJid: input.alternateSenderJid,
      alternateTried: false,
      expiresAtMs: input.nowMs + UNAVAILABLE_REQUEST_TTL_MS,
      fulfilled: false,
      waiters: [],
    };
    const list = this.activePendingUnavailable(userId, input.nowMs);
    list.push(pending);
    this.pendingUnavailable.set(userId, list);
    return pending;
  }

  private settlePendingUnavailable(pending: PendingUnavailableRequest): void {
    if (pending.fulfilled) return;
    pending.fulfilled = true;
    const waiters = pending.waiters.splice(0);
    for (const wake of waiters) wake();
  }

  private waitForPendingUnavailable(pending: PendingUnavailableRequest, timeoutMs: number): Promise<boolean> {
    if (pending.fulfilled) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const index = pending.waiters.indexOf(wake);
        if (index >= 0) pending.waiters.splice(index, 1);
        resolve(pending.fulfilled);
      }, timeoutMs);
      const wake = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      };
      pending.waiters.push(wake);
    });
  }

  private removePendingUnavailable(userId: string, pending: PendingUnavailableRequest): void {
    const list = this.pendingUnavailable.get(userId);
    if (!list) return;
    const next = list.filter((item) => item !== pending);
    if (next.length === 0) this.pendingUnavailable.delete(userId);
    else this.pendingUnavailable.set(userId, next);
  }

  private findPendingUnavailableForMessage(
    userId: string,
    parsed: ParsedMessage,
    unavailableRequestId: string | null,
    nowMs: number,
  ): PendingUnavailableRequest | null {
    const list = this.activePendingUnavailable(userId, nowMs);
    if (list.length === 0) return null;
    if (unavailableRequestId) {
      const matches = list.filter(
        (pending) => pending.waId === parsed.waId && pending.requestIds.includes(unavailableRequestId),
      );
      const found = matches.find((pending) => !pending.fulfilled) ?? matches[0];
      if (found) return found;
    }
    const arrival = new Set(this.relatedChatJids(userId, parsed.chatJid, parsed.altChatJid ?? null));
    const matches = list.filter((pending) => {
      if (pending.waId !== parsed.waId) return false;
      const pendingJids = new Set(
        [pending.chatJid, ...pending.aliases].map((jid) => normalizeChatJid(jid)).filter(Boolean),
      );
      return [...pendingJids].some((jid) => arrival.has(jid));
    });
    return matches.find((pending) => !pending.fulfilled) ?? matches[0] ?? null;
  }

  private async isRequestedConversationReadable(
    userId: string,
    user: UserRow,
    primaryJid: string,
    aliases: string[],
  ): Promise<boolean> {
    const primary = await this.getChat(userId, primaryJid);
    if (!primary || !canRead(user.permission_mode, { jid: primary.jid, isGroup: primary.is_group, permission: primary.permission })) {
      return false;
    }
    for (const jid of Array.from(new Set(aliases))) {
      const chat = await this.getChat(userId, jid);
      if (!chat) continue;
      if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
        return false;
      }
    }
    return true;
  }

  private async storeRequestedOlderMessage(
    userId: string,
    user: UserRow,
    parsed: ParsedMessage,
    pending: PendingUnavailableRequest,
    nowMs: number,
  ): Promise<boolean> {
    if (parsed.text === "[mensagem apagada]" || parsed.text.startsWith("[mensagem não descriptografada")) {
      return false;
    }
    const related = Array.from(
      new Set([
        pending.chatJid,
        ...pending.aliases,
        ...this.relatedChatJids(userId, parsed.chatJid, parsed.altChatJid ?? null),
      ]),
    );
    if (!(await this.isRequestedConversationReadable(userId, user, pending.chatJid, related))) return false;
    if (related.some((jid) => this.wasErased(userId, jid, null, parsed.waId, nowMs))) return false;
    return this.storeOlderOnDemand(userId, user, parsed, nowMs);
  }

  private unavailableQuotaFor(userId: string, nowMs: number): UnavailableQuotaState {
    let state = this.unavailableQuota.get(userId);
    if (!state) {
      state = { byMessageId: new Map(), timestamps: [] };
      this.unavailableQuota.set(userId, state);
    }
    for (const [id, at] of state.byMessageId) {
      if (nowMs - at >= UNAVAILABLE_DEDUPE_MS) state.byMessageId.delete(id);
    }
    state.timestamps = state.timestamps.filter((at) => nowMs - at < HOUR_MS);
    return state;
  }

  private allowUnavailableRequest(userId: string, waId: string, nowMs: number, retry = false): boolean {
    const state = this.unavailableQuotaFor(userId, nowMs);
    if (state.timestamps.length >= UNAVAILABLE_MAX_PER_HOUR) return false;
    if (!retry) {
      const last = state.byMessageId.get(waId);
      if (last !== undefined && nowMs - last < UNAVAILABLE_DEDUPE_MS) return false;
    }
    return true;
  }

  private markUnavailableRequest(userId: string, waId: string, nowMs: number, retry = false): void {
    const state = this.unavailableQuotaFor(userId, nowMs);
    state.timestamps.push(nowMs);
    if (!retry || !state.byMessageId.has(waId)) state.byMessageId.set(waId, nowMs);
  }

  private alternateUnavailableSender(
    userId: string,
    senderJid: string,
    ownPhoneJid: string | null,
    ownLidJid: string | null,
  ): string | null {
    const normalized = normalizeChatJid(senderJid);
    if (!normalized) return null;
    if (ownPhoneJid && normalized === ownPhoneJid) {
      return ownLidJid && ownLidJid !== normalized ? ownLidJid : null;
    }
    if (ownLidJid && normalized === ownLidJid) {
      return ownPhoneJid && ownPhoneJid !== normalized ? ownPhoneJid : null;
    }
    const alias = this.identity.aliasOf(userId, normalized);
    if (!alias) return null;
    const normalizedAlias = normalizeChatJid(alias);
    return normalizedAlias && normalizedAlias !== normalized ? normalizedAlias : null;
  }

  private resolveUnavailableSender(
    userId: string,
    account: AccountRow | null,
    chat: ChatRow,
    anchor: TechnicalAnchor,
  ): { senderJid: string; alternateSenderJid: string | null } | null {
    const accountPhone = account ? this.accountPhone(account) : null;
    if (accountPhone) this.identity.rememberOwnerPhone(userId, accountPhone);
    const ownPhoneRaw = accountPhone ?? this.identity.ownerPhone(userId);
    const ownPhone = ownPhoneRaw ? ownPhoneRaw.replace(/\D/g, "") : null;
    const ownPhoneJid =
      ownPhone && ownPhone.length >= 10 && ownPhone.length <= 15
        ? normalizeChatJid(`${ownPhone}@s.whatsapp.net`)
        : null;
    const ownerLidRaw = this.identity.ownerLid(userId);
    const ownLidJid = ownerLidRaw ? normalizeChatJid(ownerLidRaw) : null;
    const chatJid = normalizeChatJid(chat.jid);
    const chatAlias = normalizeChatJid(this.identity.aliasOf(userId, chatJid) ?? "");
    const isSelfChat =
      !chat.is_group &&
      ((Boolean(ownPhoneJid) && (chatJid === ownPhoneJid || chatAlias === ownPhoneJid)) ||
        (Boolean(ownLidJid) && (chatJid === ownLidJid || chatAlias === ownLidJid)));
    const withAlternate = (senderJid: string): { senderJid: string; alternateSenderJid: string | null } => ({
      senderJid,
      alternateSenderJid: this.alternateUnavailableSender(userId, senderJid, ownPhoneJid, ownLidJid),
    });
    const storedRaw = anchor.senderJid?.trim();
    const stored = storedRaw ? normalizeChatJid(storedRaw) || storedRaw : "";
    const storedIsOwn =
      Boolean(stored) &&
      ((Boolean(ownPhoneJid) && stored === ownPhoneJid) || (Boolean(ownLidJid) && stored === ownLidJid));
    // Mensagens enviadas por mim em 1:1: o histórico do WuzAPI grava o JID do contato
    // como remetente, então o remetente real é o próprio usuário (exceto conversa consigo mesmo).
    if (!chat.is_group && anchor.fromMe && !isSelfChat) {
      if (storedIsOwn) return withAlternate(stored);
      const own = ownPhoneJid ?? ownLidJid;
      return own ? withAlternate(own) : null;
    }
    if (stored) return withAlternate(stored);
    if (!chat.is_group) return withAlternate(chatJid);
    if (!anchor.fromMe) return null;
    const own = ownPhoneJid ?? ownLidJid;
    return own ? withAlternate(own) : null;
  }

  private async findLatestKnownMessage(userId: string, chatJid: string, hours: RetentionHours): Promise<{
    related: string[];
    latest: TechnicalAnchor | null;
    contentIds: Set<string>;
    revokedIds: Set<string>;
  }> {
    const related = this.relatedChatJids(userId, chatJid);
    const contentIds = new Set<string>();
    const revokedIds = new Set<string>();
    let latest: TechnicalAnchor | null = null;
    const addCandidate = (candidate: TechnicalAnchor): void => {
      if (!candidate.waId || !Number.isFinite(candidate.sentAtMs)) return;
      const normalized: TechnicalAnchor = {
        waId: candidate.waId,
        fromMe: candidate.fromMe,
        sentAtMs: candidate.sentAtMs,
        ...(candidate.senderJid?.trim() ? { senderJid: candidate.senderJid.trim() } : {}),
      };
      if (!latest || normalized.sentAtMs > latest.sentAtMs) {
        if (latest && latest.waId === normalized.waId && !normalized.senderJid && latest.senderJid) {
          latest = { ...normalized, senderJid: latest.senderJid };
        } else {
          latest = normalized;
        }
        return;
      }
      if (latest && normalized.sentAtMs === latest.sentAtMs && normalized.waId === latest.waId) {
        if (!latest.senderJid && normalized.senderJid) latest = { ...latest, senderJid: normalized.senderJid };
      }
    };
    for (const jid of related) {
      const hash = this.jidHash(jid);
      const entries = await this.messages.listChat(userId, hash, this.perChatCap(hours, userId, hash));
      for (const entry of entries) {
        const decoded = this.decode(entry);
        if (!decoded) continue;
        if (this.isAnchorableMessage(decoded)) {
          contentIds.add(decoded.waId);
          addCandidate({
            waId: decoded.waId,
            fromMe: decoded.fromMe,
            sentAtMs: entry.sentAtMs,
            ...(decoded.senderJid ? { senderJid: decoded.senderJid } : {}),
          });
        } else if (decoded.text === "[mensagem apagada]") {
          revokedIds.add(decoded.waId);
        } else if (this.isFallbackAnchorMessage(decoded)) {
          addCandidate({
            waId: decoded.waId,
            fromMe: decoded.fromMe,
            sentAtMs: entry.sentAtMs,
            ...(decoded.senderJid ? { senderJid: decoded.senderJid } : {}),
          });
        }
      }
      const technical = await this.messages.getAnchor(userId, hash);
      if (technical) addCandidate(technical);
      const persisted = await this.readPersistedAnchor(userId, hash);
      if (persisted) addCandidate(persisted);
    }
    for (const pending of await this.readPendingAnchorsForHashes(userId, related.map((jid) => this.jidHash(jid)))) {
      addCandidate(pending);
    }
    return { related, latest, contentIds, revokedIds };
  }

  private async sendUnavailableMessageRequest(
    userId: string,
    token: string,
    input: {
      chatJid: string;
      aliases: string[];
      waId: string;
      senderJid: string;
      alternateSenderJid: string | null;
    },
    existingPending?: PendingUnavailableRequest,
  ): Promise<{ sent: boolean; pending: PendingUnavailableRequest | null }> {
    const nowMs = Date.now();
    const retry = Boolean(existingPending);
    if (!this.allowUnavailableRequest(userId, input.waId, nowMs, retry)) {
      return { sent: false, pending: null };
    }
    const pending = existingPending ?? this.registerPendingUnavailable(userId, { ...input, nowMs });
    if (existingPending) {
      existingPending.alternateTried = true;
      existingPending.expiresAtMs = Math.max(existingPending.expiresAtMs, nowMs + UNAVAILABLE_REQUEST_TTL_MS);
    }
    this.markUnavailableRequest(userId, input.waId, nowMs, retry);
    try {
      const requestId = await this.wuzapi.requestUnavailableMessage(token, {
        chat: input.chatJid,
        sender: input.senderJid,
        id: input.waId,
      });
      if (requestId && !pending.requestIds.includes(requestId)) pending.requestIds.push(requestId);
      return { sent: true, pending };
    } catch {
      if (!existingPending && !pending.fulfilled) this.removePendingUnavailable(userId, pending);
      return { sent: false, pending: existingPending ?? null };
    }
  }

  private async maybeRequestLatestMissingMessage(
    userId: string,
    chatJid: string,
  ): Promise<{ requested: boolean; pending: PendingUnavailableRequest | null }> {
    const user = await this.getUser(userId);
    if (!user) return { requested: false, pending: null };
    const chat = await this.getChat(userId, chatJid);
    if (!chat) return { requested: false, pending: null };
    if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return { requested: false, pending: null };
    }
    const account = await this.getAccount(userId);
    const token = this.connectedTokenFor(account);
    if (!token) return { requested: false, pending: null };
    // Sincroniza a âncora mais nova do cache para o banco antes de buscar pelo id.
    await this.reconcilePendingAnchors(userId, [chat.jid]);
    const hours = normalizeRetentionHours(user.retention_hours);
    const lookup = await this.findLatestKnownMessage(userId, chat.jid, hours);
    const latest = lookup.latest;
    if (!latest) return { requested: false, pending: null };
    if (lookup.contentIds.has(latest.waId)) return { requested: false, pending: null };
    if (lookup.revokedIds.has(latest.waId)) return { requested: false, pending: null };
    const nowMs = Date.now();
    if (lookup.related.some((jid) => this.wasErased(userId, jid, null, latest.waId, nowMs))) {
      return { requested: false, pending: null };
    }
    if (!(await this.isRequestedConversationReadable(userId, user, chat.jid, lookup.related))) {
      return { requested: false, pending: null };
    }
    const sender = this.resolveUnavailableSender(userId, account, chat, latest);
    if (!sender) return { requested: false, pending: null };
    const result = await this.sendUnavailableMessageRequest(userId, token, {
      chatJid: normalizeChatJid(chat.jid) || chat.jid,
      aliases: lookup.related,
      waId: latest.waId,
      senderJid: sender.senderJid,
      alternateSenderJid: sender.alternateSenderJid,
    });
    return { requested: result.sent, pending: result.pending };
  }

  /** Verifica a mensagem mais recente conhecida e, se faltar conteúdo, pede-a ao celular pelo id. */
  async requestLatestMissingMessage(userId: string, chatJid: string): Promise<boolean> {
    const result = await this.maybeRequestLatestMissingMessage(userId, chatJid);
    return result.requested;
  }

  private async retryUnavailableWithAlternateSender(
    userId: string,
    token: string,
    pending: PendingUnavailableRequest,
  ): Promise<void> {
    if (pending.fulfilled || pending.alternateTried || !pending.alternateSenderJid) return;
    if (pending.expiresAtMs <= Date.now()) return;
    await this.sendUnavailableMessageRequest(
      userId,
      token,
      {
        chatJid: pending.chatJid,
        aliases: pending.aliases,
        waId: pending.waId,
        senderJid: pending.alternateSenderJid,
        alternateSenderJid: null,
      },
      pending,
    );
  }

  /**
   * Tool sync_chat_history: pede ao celular mensagens anteriores à âncora mais antiga da
   * conversa liberada e espera até ON_DEMAND_WAIT_MS pelo webhook HistorySync.
   * Mensagens além da retenção entram só em memória temporária por 1h.
   * Aceita beforeMessageId (id presente no cache da conversa) para ancorar explicitamente;
   * sem ele, reutiliza a âncora salva quando uma lacuna foi detectada e ainda não há
   * mensagem real no cache entre o lote antigo e essa âncora.
   */
  async syncChatHistory(
    userId: string,
    chatJid: string,
    count: number,
    waitMs = ON_DEMAND_WAIT_MS,
    beforeMessageId?: string,
  ): Promise<ChatHistorySyncResult> {
    const user = await this.getUser(userId);
    const chat = user ? await this.getChat(userId, chatJid) : null;
    if (!user || !chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return { status: "blocked" };
    }
    const token = await this.connectedToken(userId);
    if (!token) return { status: "disconnected" };
    const hours = normalizeRetentionHours(user.retention_hours);
    // Repara o banco se o cache tiver uma âncora técnica mais nova (inclusive de outra máquina).
    await this.reconcilePendingAnchors(userId, [chat.jid]);
    const chatHash = this.jidHash(chat.jid);
    let anchor: SyncAnchor | null = null;
    let missingBeforeNote: string | null = null;
    const explicitId = beforeMessageId?.trim();
    if (explicitId) {
      const entry = await this.messages.get(userId, chatHash, explicitId);
      const decoded = entry ? this.decode(entry) : null;
      if (entry && decoded) {
        anchor = { waId: decoded.waId, fromMe: decoded.fromMe, sentAtMs: entry.sentAtMs, source: "cache" };
      } else {
        missingBeforeNote =
          "O id informado em before_message_id não foi encontrado no cache da conversa; foi usada a âncora padrão.";
      }
    }
    let reusedGapAnchor = false;
    if (!anchor) {
      const normalAnchor = await this.findSyncAnchor(userId, chat.jid);
      const gap = this.getGapAnchor(userId, [chatHash]);
      if (gap) {
        const hasBetween = await this.hasRealContentBetween(
          userId,
          [chatHash, ...gap.chatHashes],
          gap.oldBoundaryMs,
          gap.anchor.sentAtMs,
          hours,
        );
        if (hasBetween) {
          this.clearGapAnchor(userId, gap);
          anchor = normalAnchor;
        } else {
          anchor = { ...gap.anchor, source: gap.source };
          reusedGapAnchor = true;
        }
      } else {
        anchor = normalAnchor;
      }
    }
    if (!anchor) return { status: "no_anchor" };
    const safeCount = Math.min(200, Math.max(1, Math.trunc(count) || 50));
    const request = this.registerOnDemandRequest(userId, chat.jid, null, true, anchor);
    try {
      await this.wuzapi.requestHistorySync(token, this.requestFor(chat.jid, anchor, safeCount));
    } catch {
      this.removeOnDemandRequest(userId, request);
      return { status: "request_failed" };
    }
    const latestRequest = await this.maybeRequestLatestMissingMessage(userId, chat.jid);
    const latestRequested = latestRequest.requested;
    const waitStartedMs = Date.now();
    const arrived = await this.waitForOnDemand(request, waitMs);
    if (latestRequest.pending && !latestRequest.pending.fulfilled) {
      const remainingMs = waitStartedMs + waitMs - Date.now();
      if (remainingMs > 0) {
        await this.waitForPendingUnavailable(
          latestRequest.pending,
          Math.min(remainingMs, UNAVAILABLE_RESPONSE_GRACE_MS),
        );
      }
    }
    if (
      latestRequest.pending &&
      !latestRequest.pending.fulfilled &&
      !latestRequest.pending.alternateTried &&
      latestRequest.pending.alternateSenderJid
    ) {
      await this.retryUnavailableWithAlternateSender(userId, token, latestRequest.pending);
    }
    // Garante que a importação em segundo plano terminou antes de ler o cache.
    if (arrived || latestRequest.pending?.fulfilled) await this.withUserQueue(userId, async () => undefined);
    // Devolve tudo o que está vivo na conversa (inclusive o que foi trazido além da retenção).
    const messages = await this.listMessages(
      userId,
      chat.jid,
      messageCapForRetention(this.config.messageCachePerChatCap, hours, ON_DEMAND_EXTRA_CAP),
      false,
    );
    const gapDetected = request.gapDetected || reusedGapAnchor;
    const recentGap = await this.recentHistoryGap(userId, chat.jid, { user, chat });
    const notes: string[] = [];
    if (missingBeforeNote) notes.push(missingBeforeNote);
    const gapNote = request.gapNote ?? (reusedGapAnchor ? SYNC_GAP_REUSED_NOTE : undefined);
    if (gapNote) notes.push(gapNote);
    if (recentGap.suspected && recentGap.note) notes.push(recentGap.note);
    if (latestRequested) notes.push(LATEST_MESSAGE_REQUEST_NOTE);
    const note = notes.length > 0 ? notes.join(" ") : undefined;
    const result: ChatHistorySyncResult = {
      status: arrived ? "synced" : "pending",
      imported: request.imported,
      importedOlder: request.importedOlder,
      anchorSource: anchor.source,
      messages,
      retentionHours: hours,
      ...(gapDetected ? { gapDetected: true } : {}),
      ...(recentGap.suspected ? { recentGapSuspected: true } : {}),
      ...(latestRequested ? { latestMessageRequested: true } : {}),
      ...(note ? { note } : {}),
    };
    // O pedido segue ativo até expirar (60s), para lotes ON_DEMAND que cheguem logo depois.
    return result;
  }

  async ingestPushNameEvent(userId: string, event: Record<string, unknown>): Promise<void> {
    const parsed = parsePushNameEvent(event);
    if (!parsed) return;
    for (const jid of parsed.jids) {
      this.identity.rememberName(userId, jid, parsed.name, NAME_RANK_PUSH_AGENDA);
      const existing = await this.getChat(userId, jid);
      if (!existing || existing.is_group) continue;
      await this.upsertChat(userId, { jid, isGroup: false, name: parsed.name });
    }
    await this.flushPendingTagAliasesQuietly(userId);
  }

  async readableChats(userId: string): Promise<ChatRow[]> {
    const user = await this.getUser(userId);
    if (!user) return [];
    const chats = await this.listRecentChats(userId, 200);
    return chats.filter((chat) => canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission }));
  }

  /** Quantidade de mensagens vivas no cache efêmero de uma conversa (usado por list_chats). */
  async cachedCount(userId: string, jid: string): Promise<number> {
    const user = await this.getUser(userId);
    const hours = normalizeRetentionHours(user?.retention_hours);
    const hash = this.jidHash(jid);
    const entries = await this.messages.listChat(userId, hash, this.perChatCap(hours, userId, hash));
    return entries.length;
  }

  /** Última mensagem viva no cache efêmero (prévia só para as tools, nunca para o painel). */
  async cachedPreview(userId: string, jid: string): Promise<string | null> {
    const entries = await this.messages.listChat(userId, this.jidHash(jid), 1);
    const message = entries[0] ? this.decode(entries[0]) : null;
    if (!message) return null;
    return presentLegacy(message).text || null;
  }

  private connectedTokenFor(account: AccountRow | null): string | null {
    if (!account || account.status !== "connected") return null;
    try {
      return this.accountToken(account);
    } catch {
      return null;
    }
  }

  private async ensureIdentityContacts(userId: string, token: string): Promise<void> {
    const key = `identity:contacts:${userId}`;
    const inFlight = this.identityInFlight.get(key);
    if (inFlight) return inFlight;
    const now = Date.now();
    const last = this.identityContactsSyncedAt.get(userId);
    if (last !== undefined && now - last < CONTACT_NAMES_TTL_MS) return;
    const retry = this.identityContactsRetryAt.get(userId);
    if (retry !== undefined && now < retry) return;
    const promise = (async () => {
      try {
        const contacts = await this.wuzapi.listContacts(token);
        if (contacts.length === 0) {
          this.identityContactsRetryAt.set(userId, Date.now() + IDENTITY_RETRY_MS);
          return;
        }
        for (const contact of contacts) {
          const jid = normalizeChatJid(contact.jid);
          if (!jid) continue;
          const rank = contact.source === "push" ? NAME_RANK_PUSH_AGENDA : NAME_RANK_AGENDA;
          this.identity.rememberName(userId, jid, contact.name, rank);
        }
        this.identityContactsSyncedAt.set(userId, Date.now());
        this.identityContactsRetryAt.delete(userId);
      } catch {
        this.identityContactsRetryAt.set(userId, Date.now() + IDENTITY_RETRY_MS);
      } finally {
        this.identityInFlight.delete(key);
      }
    })();
    this.identityInFlight.set(key, promise);
    return promise;
  }

  private async ensureOwnerLid(userId: string, token: string, phone: string): Promise<void> {
    const key = `identity:owner:${userId}`;
    const inFlight = this.identityInFlight.get(key);
    if (inFlight) return inFlight;
    if (!this.identity.shouldFetchOwnerLid(userId, Date.now())) return;
    const promise = (async () => {
      try {
        const lid = await this.wuzapi.getLidForPhone(token, phone);
        if (lid) this.identity.rememberOwnerLid(userId, phone, lid, Date.now());
        else this.identity.markOwnerLidNegative(userId, Date.now());
      } catch {
        this.identity.markOwnerLidNegative(userId, Date.now());
      } finally {
        this.identityInFlight.delete(key);
      }
    })();
    this.identityInFlight.set(key, promise);
    return promise;
  }

  private async ensureGroupIdentity(userId: string, token: string, groupJid: string): Promise<void> {
    const key = `identity:group:${userId}:${groupJid}`;
    const inFlight = this.identityInFlight.get(key);
    if (inFlight) return inFlight;
    const now = Date.now();
    if (this.identity.isGroupFresh(userId, groupJid, now, GROUP_PARTICIPANT_TTL_MS)) return;
    const failKey = `${userId}|${groupJid}`;
    const failedAt = this.identityGroupInfoFailedAt.get(failKey);
    if (failedAt !== undefined && now - failedAt < IDENTITY_RETRY_MS) return;
    const recent = (this.identityGroupInfoTimes.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= GROUP_INFO_IDENTITY_MAX_PER_MINUTE) {
      this.identityGroupInfoTimes.set(userId, recent);
      return;
    }
    recent.push(now);
    this.identityGroupInfoTimes.set(userId, recent);
    const promise = (async () => {
      try {
        const info = await this.wuzapi.getGroupInfo(token, groupJid);
        if (!info) {
          this.identityGroupInfoFailedAt.set(failKey, Date.now());
          return;
        }
        this.identity.rememberGroup(userId, groupJid, info.participants, Date.now());
        this.identityGroupInfoFailedAt.delete(failKey);
      } catch {
        this.identityGroupInfoFailedAt.set(failKey, Date.now());
      } finally {
        this.identityInFlight.delete(key);
      }
    })();
    this.identityInFlight.set(key, promise);
    return promise;
  }

  /**
   * Busca GET /user/lid/<telefone> para telefones já conhecidos sem LID
   * (dono primeiro, depois contatos/participantes/menções), no máximo
   * IDENTITY_LID_MAX_PER_PASS por passagem, com cache negativo por telefone.
   */
  private async ensureKnownLids(userId: string, token: string, ownPhone: string | null): Promise<void> {
    const key = `identity:lids:${userId}`;
    const inFlight = this.identityInFlight.get(key);
    if (inFlight) return inFlight;
    const promise = (async () => {
      try {
        const now = Date.now();
        let remaining = IDENTITY_LID_MAX_PER_PASS;
        const ownerDigits = ownPhone ? ownPhone.replace(/\D/g, "") : null;
        if (ownerDigits && remaining > 0 && this.identity.shouldFetchOwnerLid(userId, now)) {
          remaining -= 1;
          await this.ensureOwnerLid(userId, token, ownerDigits);
        }
        if (remaining <= 0) return;
        const phones = this.identity.phonesNeedingLid(userId, now, LID_NEGATIVE_TTL_MS);
        for (const phone of phones) {
          if (remaining <= 0) break;
          if (ownerDigits && phone === ownerDigits) continue;
          if (!this.identity.shouldFetchKnownLid(userId, phone, now, LID_NEGATIVE_TTL_MS)) continue;
          remaining -= 1;
          try {
            const lid = await this.wuzapi.getLidForPhone(token, phone);
            if (lid) this.identity.rememberKnownLid(userId, phone, lid, Date.now());
            else this.identity.markKnownLidNegative(userId, phone, Date.now());
          } catch {
            this.identity.markKnownLidNegative(userId, phone, Date.now());
          }
        }
      } finally {
        this.identityInFlight.delete(key);
      }
    })();
    this.identityInFlight.set(key, promise);
    return promise;
  }

  /**
   * Resolve diretório de identidade sob demanda, com TTL e limites por conta.
   * Contatos e /group/info compartilham os timestamps de throttling; falha de
   * API é engolida e a apresentação cai no fallback, sem logar JIDs/nomes.
   */
  private async ensureIdentity(
    userId: string,
    token: string,
    groupJid: string | null,
    account?: AccountRow | null,
  ): Promise<void> {
    this.identity.pruneInactive(Date.now(), IDENTITY_TTL_MS);
    const ownPhone = (account ? this.accountPhone(account) : null) ?? this.identity.ownerPhone(userId);
    if (ownPhone) this.identity.rememberOwnerPhone(userId, ownPhone);
    await this.ensureIdentityContacts(userId, token);
    if (groupJid && isGroupJid(groupJid)) await this.ensureGroupIdentity(userId, token, groupJid);
    await this.ensureKnownLids(userId, token, ownPhone);
  }

  private async identityChatNames(userId: string): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const chat of await this.listIndividualChats(userId)) {
      const name = sanitizeIdentityName(stripSelfSuffix(chat.name));
      if (!name) continue;
      const jid = normalizeChatJid(chat.jid);
      names.set(jid, name);
      const phone = phoneFromJid(jid);
      if (phone) names.set(phone, name);
    }
    return names;
  }

  private async presentationContext(userId: string, account: AccountRow | null): Promise<{
    chatNames: Map<string, string>;
    ownerPhone: string | null;
    ownerLid: string | null;
  }> {
    this.identity.pruneInactive(Date.now(), IDENTITY_TTL_MS);
    const ownerPhone = (account ? this.accountPhone(account) : null) ?? this.identity.ownerPhone(userId);
    if (ownerPhone) this.identity.rememberOwnerPhone(userId, ownerPhone);
    return {
      chatNames: await this.identityChatNames(userId),
      ownerPhone,
      ownerLid: this.identity.ownerLid(userId),
    };
  }

  private presentMessage(
    userId: string,
    chat: ChatRow,
    message: CachedMessage,
    ctx: { chatNames: Map<string, string>; ownerPhone: string | null; ownerLid: string | null },
    audioOutcome?: { text: string; readable: boolean } | null,
  ): Record<string, unknown> {
    const legacy = presentLegacy(message);
    const kind = legacy.kind;
    let text = legacy.text;
    let readable = legacy.readable;
    let unsupported = legacy.unsupported;

    if (kind === "audio" && audioOutcome) {
      text = audioOutcome.text;
      readable = audioOutcome.readable;
      unsupported = false;
    }

    if (kind === "poll" && message.pollVotes) {
      const entries = Object.entries(message.pollVotes);
      if (entries.length > 0 && !text.includes(" — votos: ")) {
        const rendered = entries.map(([voterJid, options]) => {
          const voter = this.identity.labelFor(userId, voterJid, null, null, ctx.chatNames);
          return `${voter}: ${options.join(", ")}`;
        });
        text += ` — votos: ${rendered.join("; ")}`;
      }
    }

    const mentionResult = this.identity.applyMentions(userId, {
      text,
      mentionJids: message.mentionJids ?? [],
      groupMentionLabels: message.groupMentionLabels ?? [],
      mentionAllHint: message.mentionAllHint === true,
      groupJid: chat.is_group ? chat.jid : null,
      ownerPhone: ctx.ownerPhone,
      ownerLid: ctx.ownerLid,
      chatNames: ctx.chatNames,
    });
    text = mentionResult.text;

    const meSender = (message.senderJid ?? "").trim() === "me";
    let senderJid = meSender ? "" : normalizeChatJid(message.senderJid || "");
    if (!senderJid && !message.fromMe) senderJid = chat.jid;
    const from = message.fromMe
      ? "Você"
      : this.identity.labelFor(
          userId,
          senderJid || message.senderJid,
          message.senderAltJid ?? null,
          message.senderName,
          ctx.chatNames,
        );
    const includeFromId =
      !meSender &&
      Boolean(senderJid) &&
      (chat.is_group || from !== senderJid);
    const includeMentions = chat.is_group || mentionResult.mentions.length > 0;

    const out: Record<string, unknown> = {
      id: message.waId,
      chat_id: chat.jid,
      from,
      ...(includeFromId ? { from_id: senderJid } : {}),
      from_me: message.fromMe,
      kind,
      text,
      sent_at: message.sentAt,
      ...(includeMentions ? { mentions: mentionResult.mentions } : {}),
      ...(mentionResult.mentionIds.length > 0 ? { mention_ids: mentionResult.mentionIds } : {}),
      mentions_me: mentionResult.mentionsMe,
      mentions_all: mentionResult.mentionsAll,
      readable,
      unsupported,
    };
    if (MEDIA_KINDS.has(kind) && text !== "[mensagem apagada]") {
      out.media_available = isDownloadableMedia(message.media);
      out.media_hint = "use get_media com chat_id e message_id para ver/transcrever";
    }
    return out;
  }

  private messageNeedsPresentation(message: CachedMessage): boolean {
    if (message.text.includes("@")) return true;
    if (message.mentionJids && message.mentionJids.length > 0) return true;
    if (message.groupMentionLabels && message.groupMentionLabels.length > 0) return true;
    if (message.pollVotes && Object.keys(message.pollVotes).length > 0) return true;
    if (message.kind === "unsupported" || message.kind === "other") return true;
    if (["image", "video", "document", "sticker", "audio"].includes(message.kind)) return true;
    if (message.text.startsWith("[")) return true;
    return false;
  }


  /**
   * Detecta que a memória temporária perdeu os dados: o marcador de época gravado no cache
   * sumiu (Redis recriado/reiniciado, ou processo reiniciado sem Redis) ou mudou.
   * Sem migração: o marcador vive só no próprio cache, nunca no banco.
   */
  async checkCacheEpoch(): Promise<boolean> {
    const cache = this.messages;
    if (typeof cache.readEpochMarker !== "function" || typeof cache.ensureEpochMarker !== "function") return false;
    const state = this.cacheRecovery;
    try {
      const marker = await cache.readEpochMarker();
      if (marker !== null && marker === state.epoch) return state.pending;
      if (marker !== null && state.epoch === null) {
        // Processo novo, cache intacto: só adota o marcador existente.
        state.epoch = marker;
        return false;
      }
      const fresh = randomUUID();
      const current = marker === null ? await cache.ensureEpochMarker(fresh) : marker;
      state.epoch = current;
      state.pending = true;
      state.doneUsers.clear();
      state.requestedChats.clear();
      return true;
    } catch {
      return state.pending;
    }
  }

  /** Passa pelas contas e repõe o histórico das conversas liberadas, com limites de taxa. */
  async recoverLostCache(): Promise<void> {
    const state = this.cacheRecovery;
    if (state.running) return state.running;
    state.running = (async () => {
      const pending = await this.checkCacheEpoch();
      if (!pending) return;
      let users: Array<{ user_id: string }>;
      try {
        const result = await this.db.query<{ user_id: string }>(
          "SELECT DISTINCT user_id FROM chats WHERE sync_anchor_enc IS NOT NULL UNION SELECT DISTINCT user_id FROM pending_sync_anchors",
        );
        users = result.rows;
      } catch {
        return;
      }
      let allDone = true;
      for (const row of users) {
        if (state.doneUsers.has(row.user_id)) continue;
        const done = await this.recoverUserCache(row.user_id);
        if (done) state.doneUsers.add(row.user_id);
        else allDone = false;
      }
      if (allDone) state.pending = false;
    })().finally(() => {
      state.running = null;
    });
    return state.running;
  }

  /** Dispara a recuperação sem bloquear a leitura que a chamou. */
  scheduleCacheRecovery(): void {
    void this.recoverLostCache().catch(() => undefined);
  }

  private takeRecoveryBudget(userId: string, nowMs: number): boolean {
    const state = this.cacheRecovery;
    const hourAgo = nowMs - HOUR_MS;
    const minuteAgo = nowMs - 60_000;
    state.serverRuns = state.serverRuns.filter((t) => t > minuteAgo);
    const userRuns = (state.userRuns.get(userId) ?? []).filter((t) => t > hourAgo);
    state.userRuns.set(userId, userRuns);
    if (state.serverRuns.length >= RECOVERY_SERVER_REQUESTS_PER_MINUTE) return false;
    if (userRuns.length >= RECOVERY_USER_REQUESTS_PER_HOUR) return false;
    state.serverRuns.push(nowMs);
    userRuns.push(nowMs);
    return true;
  }

  /** Devolve true quando a conta terminou (ou não precisa), false quando ficou para depois por limite de taxa. */
  private async recoverUserCache(userId: string): Promise<boolean> {
    const user = await this.getUser(userId);
    if (!user) return true;
    const token = await this.connectedToken(userId);
    if (!token) return true;
    const hours = normalizeRetentionHours(user.retention_hours);
    const oldestAllowedMs = Date.now() - hours * HOUR_MS;
    const chats = await this.listRecentChats(userId, 500);
    const seen = new Set<string>();
    let deferred = false;
    for (const chat of chats) {
      if (!canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) continue;
      const related = this.relatedChatJids(userId, chat.jid);
      const hashes = Array.from(new Set(related.map((jid) => this.jidHash(jid)))).sort();
      const key = hashes.join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      const requestedKey = userId + ":" + key;
      if (this.cacheRecovery.requestedChats.has(requestedKey)) continue;
      let aliasBlocked = false;
      for (const jid of related) {
        const row = await this.getChat(userId, jid);
        if (row && !canRead(user.permission_mode, { jid: row.jid, isGroup: row.is_group, permission: row.permission })) aliasBlocked = true;
      }
      if (aliasBlocked) continue;
      const activity = await this.lastReadableActivityMs(userId, user, chat);
      if (activity === null || activity < oldestAllowedMs) continue;
      let cached = 0;
      for (const hash of hashes) cached += (await this.messages.listChat(userId, hash, 1)).length;
      if (cached > 0) continue;
      const anchor = await this.findRecentSyncAnchor(userId, chat.jid);
      if (!anchor) continue;
      if (!this.takeRecoveryBudget(userId, Date.now())) {
        deferred = true;
        break;
      }
      this.cacheRecovery.requestedChats.add(requestedKey);
      const count = Math.min(200, this.perChatCap(hours, userId, this.jidHash(chat.jid)));
      const request = this.registerOnDemandRequest(userId, chat.jid, null, false, anchor);
      try {
        await this.wuzapi.requestHistorySync(token, this.requestFor(chat.jid, anchor, count));
      } catch {
        this.removeOnDemandRequest(userId, request);
      }
      // A âncora é a mensagem mais recente conhecida; o pedido de histórico traz só as anteriores a ela.
      try {
        await this.requestLatestMissingMessage(userId, chat.jid);
      } catch {
        // melhor esforço
      }
      await new Promise((resolve) => setTimeout(resolve, SYNC_BUTTON_SPACING_MS));
    }
    return !deferred;
  }

  async listMessages(
    userId: string,
    chatJid: string,
    limit: number,
    transcribeAudio: boolean,
    options?: McpSearchMessagesOptions,
  ): Promise<Array<Record<string, unknown>>> {
    const user = await this.getUser(userId);
    const chat = await this.getChat(userId, chatJid);
    if (!user || !chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      throw new Error("Chat bloqueado ou inexistente.");
    }
    let filter: { tags: string[]; match: TagsMatchMode } | null = null;
    if (options?.tags !== undefined || options?.tagsMatch !== undefined) {
      filter = validateTagFilter(options.tags, options.tagsMatch);
    }
    if (filter) await this.assertConversationMatchesTagFilter(userId, chatJid, filter);
    const account = await this.getAccount(userId);
    const token = this.connectedTokenFor(account);
    if (token) await this.ensureIdentity(userId, token, chat.is_group ? chat.jid : null, account);
    const ctx = await this.presentationContext(userId, account);
    const entries = await this.messages.listChat(userId, this.jidHash(chatJid), limit);
    const out: Array<Record<string, unknown>> = [];
    for (const entry of entries.reverse()) {
      const message = this.decode(entry);
      if (!message) continue;
      let audioOutcome: { text: string; readable: boolean } | null = null;
      if (
        transcribeAudio &&
        message.kind === "audio" &&
        message.media &&
        account &&
        message.text !== "[mensagem apagada]"
      ) {
        audioOutcome = await this.transcribeMessage(account, message.media);
      }
      out.push(this.presentMessage(userId, chat, message, ctx, audioOutcome));
    }
    return out;
  }

  async listMessagesForMcp(
    userId: string,
    chatJid: string,
    limit: number,
    transcribeAudio: boolean,
    options?: McpSearchMessagesOptions,
  ): Promise<McpMessagesResult> {
    const messages = await this.listMessages(userId, chatJid, limit, transcribeAudio, options);
    const tags = await this.getChatTags(userId, chatJid);
    return { messages, tags: tags.map((tag) => tag.name) };
  }

  private async transcribeMessage(
    account: AccountRow,
    media: MediaDescriptor,
  ): Promise<{ text: string; readable: boolean }> {
    if (
      (media.seconds !== undefined && media.seconds > MEDIA_LIMITS.audioSeconds) ||
      (media.fileLength !== undefined && media.fileLength > MEDIA_LIMITS.audioBytes)
    ) {
      return { text: "[áudio — passa do limite de transcrição]", readable: false };
    }
    const release = tryAcquireMediaSlot();
    if (!release) {
      return { text: "[áudio — o servidor está ocupado para transcrever]", readable: false };
    }
    let audio: Buffer | null = null;
    try {
      try {
        audio = await this.wuzapi.downloadAudio(this.accountToken(account), media);
      } catch {
        return { text: "[áudio — transcrição indisponível]", readable: false };
      }
      if (audio.length > MEDIA_LIMITS.audioBytes) {
        return { text: "[áudio — passa do limite de transcrição]", readable: false };
      }
      let prepared: Awaited<ReturnType<typeof prepareAudioForTranscription>> | undefined;
      try {
        prepared = await prepareAudioForTranscription(
          audio,
          media.mimetype || "audio/ogg",
          media.seconds,
          this.config.transcribeMaxSeconds ?? DEFAULT_TRANSCRIBE_MAX_SECONDS,
        );
      } catch {
        return { text: "[áudio — o Zapiro não conseguiu transcrever]", readable: false };
      }
      try {
        const transcript = await transcribeAndDiscard(prepared.audio, prepared.mimeType, this.transcriber, {
          timeoutMs: prepared.timeoutMs,
        });
        if (transcript) {
          const note = prepared.note ? ` ${prepared.note}` : "";
          return { text: `[áudio] ${transcript}${note}`, readable: true };
        }
        return { text: "[áudio — o Zapiro não conseguiu transcrever]", readable: false };
      } catch (error) {
        if (isTimeoutError(error)) {
          return { text: "[áudio — a transcrição demorou demais e foi interrompida]", readable: false };
        }
        return { text: "[áudio — o Zapiro não conseguiu transcrever]", readable: false };
      } finally {
        if (prepared?.owned) prepared.audio.fill(0);
      }
    } finally {
      audio?.fill(0);
      release();
    }
  }

  async loadMediaMessage(
    userId: string,
    chatJid: string,
    messageId: string,
  ): Promise<{ account: AccountRow; chat: ChatRow; message: CachedMessage }> {
    const user = await this.getUser(userId);
    const chat = user ? await this.getChat(userId, chatJid) : null;
    if (
      !user ||
      !chat ||
      !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })
    ) {
      throw new MediaAccessError("Chat bloqueado ou inexistente.", "chat_blocked_or_missing");
    }
    const entry = await this.messages.get(userId, this.jidHash(chat.jid), messageId);
    const message = entry ? this.decode(entry) : null;
    if (!entry || !message) {
      throw new MediaAccessError(
        "Esta mensagem não está mais no cache. Ela pode ter expirado pela retenção ou ainda não ter sido sincronizada.",
        "message_not_cached",
      );
    }
    const presented = presentLegacy(message);
    if (message.text === "[mensagem apagada]" || presented.text === "[mensagem apagada]") {
      throw new MediaAccessError("Esta mensagem foi apagada e a mídia não pode mais ser baixada.", "message_revoked");
    }
    if (!MEDIA_KINDS.has(presented.kind)) {
      throw new MediaAccessError(
        "Esta mensagem não é uma mídia (imagem, vídeo, áudio, documento ou figurinha).",
        "not_media",
      );
    }
    if (!isDownloadableMedia(message.media)) {
      throw new MediaAccessError(
        "Esta mídia foi recebida antes da atualização e não pode ser baixada; peça para reenviar ou sincronize novamente.",
        "media_metadata_missing",
      );
    }
    const account = await this.getAccount(userId);
    if (!account || account.status !== "connected") {
      throw new MediaAccessError("WhatsApp desconectado.", "whatsapp_disconnected");
    }
    return { account, chat, message };
  }

  async analyzeChatMedia(
    userId: string,
    chatJid: string,
    messageId: string,
    options: { language?: string } = {},
  ): Promise<MediaAnalysis> {
    const language = options.language?.trim();
    if (language && !LANGUAGE_RE.test(language)) {
      throw new Error("Idioma inválido. Use um código como pt ou auto.");
    }
    const { account, chat, message } = await this.loadMediaMessage(userId, chatJid, messageId);
    const release = await acquireMediaSlot(userId);
    if (!release) throw new Error(MEDIA_BUSY_MESSAGE);
    try {
      return await analyzeMedia({
        config: this.config,
        wuzapi: this.wuzapi,
        transcriber: this.transcriber,
        token: this.accountToken(account),
        chatJid: chat.jid,
        message,
        language: language || undefined,
      });
    } finally {
      release();
    }
  }

  async searchMessages(userId: string, query: string, limit: number): Promise<Array<Record<string, unknown>>>;
  async searchMessages(
    userId: string,
    query: string,
    limit: number,
    options: McpSearchMessagesOptions,
  ): Promise<McpSearchMessagesResult>;
  async searchMessages(
    userId: string,
    query: string,
    limit: number,
    options?: McpSearchMessagesOptions,
  ): Promise<Array<Record<string, unknown>> | McpSearchMessagesResult> {
    const wantsResult = options !== undefined;
    let filter: { tags: string[]; match: TagsMatchMode } | null = null;
    if (options && (options.tags !== undefined || options.tagsMatch !== undefined)) {
      filter = validateTagFilter(options.tags, options.tagsMatch);
    }
    let allowed: Map<string, ChatRow>;
    let unknownTags: string[] = [];
    if (filter) {
      const { user, groups } = await this.loadConversationGroups(userId);
      if (!user) return wantsResult ? { hits: [], unknownTags: [] } : [];
      const { tags: allTags, tagsByHash } = await this.loadAllUserChatTags(userId);
      const resolved = this.resolveTagFilterNames(allTags, filter.tags);
      unknownTags = resolved.unknownTags;
      const matched = this.matchedGroupsForTagFilter(
        groups,
        tagsByHash,
        resolved.tagIds,
        unknownTags,
        filter.match,
      );
      allowed = new Map<string, ChatRow>();
      for (const item of matched) {
        for (const row of item.group.rows) allowed.set(row.hash, row.chat);
        for (const hash of item.group.hashes) {
          if (!allowed.has(hash)) allowed.set(hash, item.representative.chat);
        }
      }
    } else {
      const chats = await this.readableChats(userId);
      allowed = new Map(chats.map((chat) => [this.jidHash(chat.jid), chat]));
    }
    const account = await this.getAccount(userId);
    const token = this.connectedTokenFor(account);
    if (token) await this.ensureIdentity(userId, token, null, account);
    const ctx = await this.presentationContext(userId, account);
    // Varre todo o cache vivo da conta: após o HistorySync, vários dias de várias conversas passam de 500 mensagens.
    const entries = await this.messages.listUser(userId);
    const needle = query.trim().toLowerCase();
    const hits: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const chat = allowed.get(entry.chatHash);
      if (!chat) continue;
      const message = this.decode(entry);
      if (!message) continue;
      const rawMatch = message.text.toLowerCase().includes(needle);
      if (!rawMatch && !this.messageNeedsPresentation(message)) continue;
      const presented = this.presentMessage(userId, chat, message, ctx, null);
      const presentedText = String(presented.text ?? "").toLowerCase();
      const mentions = Array.isArray(presented.mentions)
        ? presented.mentions.map((value) => String(value).toLowerCase())
        : [];
      const presentedMatch =
        presentedText.includes(needle) || mentions.some((mention) => mention.includes(needle));
      if (!rawMatch && !presentedMatch) continue;
      hits.push({ ...presented, chat_id: chat.jid });
      if (hits.length >= limit) break;
    }
    return wantsResult ? { hits, unknownTags } : hits;
  }

  private async cacheStartedAtMs(): Promise<number | null> {
    try {
      return typeof this.messages.startedAtMs === "function" ? await this.messages.startedAtMs() : null;
    } catch {
      return null;
    }
  }

  /** Última atividade legível da conversa (própria e aliases @lid/telefone), sem ler conteúdo. */
  private async lastReadableActivityMs(userId: string, user: UserRow, chat: ChatRow): Promise<number | null> {
    const normalized = normalizeChatJid(chat.jid) || chat.jid;
    const related = this.relatedChatJids(userId, chat.jid);
    let latest: number | null = null;
    for (const jid of related) {
      const row = jid === normalized ? chat : await this.getChat(userId, jid);
      if (!row) continue;
      if (!canRead(user.permission_mode, { jid: row.jid, isGroup: row.is_group, permission: row.permission })) continue;
      const ms = row.last_message_at ? new Date(row.last_message_at).getTime() : NaN;
      if (Number.isFinite(ms)) latest = Math.max(latest ?? ms, ms);
    }
    return latest;
  }

  /** Existe âncora técnica (cache ou banco/pendente) sem ler o conteúdo das mensagens. */
  private async hasKnownAnchorForChat(userId: string, chatJid: string): Promise<boolean> {
    try {
      const user = await this.getUser(userId);
      if (!user) return false;
      const related = this.relatedChatJids(userId, chatJid);
      const hashes = Array.from(new Set(related.map((jid) => this.jidHash(jid))));
      let persistedAllowed = true;
      for (const jid of related) {
        const row = jid === (normalizeChatJid(chatJid) || chatJid) ? await this.getChat(userId, chatJid) : await this.getChat(userId, jid);
        if (!row) continue;
        if (!canRead(user.permission_mode, { jid: row.jid, isGroup: row.is_group, permission: row.permission })) {
          persistedAllowed = false;
          break;
        }
      }
      if (!persistedAllowed) return false;
      // Âncoras em memória também só contam se todos os identificadores relacionados forem legíveis.
      const memoryAnchors = await Promise.all(hashes.map((hash) => this.readRedisAnchor(userId, hash)));
      if (memoryAnchors.some((anchor) => anchor !== null)) return true;
      const persistedAnchors = await Promise.all(hashes.map((hash) => this.readPersistedAnchor(userId, hash)));
      if (persistedAnchors.some((anchor) => anchor !== null)) return true;
      const pendingAnchors = await this.readPendingAnchorsForHashes(userId, hashes);
      return pendingAnchors.length > 0;
    } catch {
      return false;
    }
  }

  private buildEmptyExplanation(
    reason: EmptyReadReason,
    text: string,
    suggestSync: boolean,
    hintStyle: "chat" | "search",
  ): EmptyReadExplanation {
    const explanation: EmptyReadExplanation = {
      empty_reason: reason,
      empty_reason_text: text,
      suggest_sync: suggestSync,
    };
    if (suggestSync) {
      explanation.sync_hint = hintStyle === "chat"
        ? "Chame sync_chat_history com o chat_id desta conversa para pedir o histórico ao celular."
        : "Use list_chats para ver as conversas liberadas e chame sync_chat_history com o chat_id da conversa desejada.";
    }
    return explanation;
  }

  private async explainEmptyChatCore(
    userId: string,
    user: UserRow,
    chat: ChatRow,
    hintStyle: "chat" | "search",
  ): Promise<EmptyReadExplanation> {
    const hours = normalizeRetentionHours(user.retention_hours);
    const nowMs = Date.now();
    const lastActivityMs = await this.lastReadableActivityMs(userId, user, chat);
    const hasAnchor = await this.hasKnownAnchorForChat(userId, chat.jid);
    const search = hintStyle === "search";
    const newMessageNote = hintStyle === "chat"
      ? "É preciso chegar uma mensagem nova nesta conversa para que o Zapiro volte a conhecê-la."
      : "É preciso chegar uma mensagem nova na conversa desejada para que o Zapiro volte a conhecê-la.";

    if (lastActivityMs !== null && lastActivityMs < nowMs - hours * HOUR_MS) {
      const base = search
        ? `A mensagem mais recente das conversas liberadas é anterior à janela de retenção (${hours} ${hours === 1 ? "hora" : "horas"}), então não há mensagens na memória temporária.`
        : `A última mensagem desta conversa é anterior à janela de retenção (${hours} ${hours === 1 ? "hora" : "horas"}), então não há mensagens na memória temporária.`;
      return this.buildEmptyExplanation(
        "outside_retention",
        hasAnchor ? base : `${base} ${newMessageNote}`,
        hasAnchor,
        hintStyle,
      );
    }

    const cacheStartedAtMs = await this.cacheStartedAtMs();
    if (cacheStartedAtMs !== null && lastActivityMs !== null && cacheStartedAtMs > lastActivityMs) {
      const base = search
        ? "A memória temporária foi reiniciada depois da mensagem mais recente das conversas liberadas, então as mensagens anteriores se perderam."
        : "A memória temporária foi reiniciada depois da última mensagem desta conversa, então as mensagens anteriores se perderam.";
      return this.buildEmptyExplanation(
        "memory_cleared",
        hasAnchor ? base : `${base} ${newMessageNote}`,
        hasAnchor,
        hintStyle,
      );
    }

    if (!hasAnchor) {
      return this.buildEmptyExplanation(
        "just_allowed",
        search
          ? `As conversas liberadas foram liberadas há pouco ou o Zapiro ainda não conhece nenhuma mensagem delas. ${newMessageNote}`
          : `Esta conversa foi liberada há pouco ou o Zapiro ainda não conhece nenhuma mensagem dela. ${newMessageNote}`,
        false,
        hintStyle,
      );
    }

    return this.buildEmptyExplanation(
      "no_cached_messages",
      search
        ? "Não há mensagens das conversas liberadas na memória temporária no momento."
        : "Não há mensagens desta conversa na memória temporária no momento.",
      true,
      hintStyle,
    );
  }

  /** Explica por que get_messages veio vazio, olhando só a conversa e seus aliases. */
  async explainEmptyChat(userId: string, chatJid: string): Promise<EmptyReadExplanation> {
    const user = await this.getUser(userId);
    const chat = user ? await this.getChat(userId, chatJid) : null;
    if (!user || !chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      throw new Error("Chat bloqueado ou inexistente.");
    }
    return this.explainEmptyChatCore(userId, user, chat, "chat");
  }

  /** Explica por que search_messages veio vazio, sem expor dados de outras contas. */
  /**
   * Explica por que search_messages veio vazio. Só considera mensagens em memória de
   * conversas liberadas: mensagens que sobraram de conversas bloqueadas não contam.
   */
  async explainEmptySearch(
    userId: string,
    options?: McpSearchMessagesOptions,
  ): Promise<EmptyReadExplanation> {
    const user = await this.getUser(userId);
    const noReadable = () => this.buildEmptyExplanation(
      "no_cached_messages",
      "Não há conversas liberadas com mensagens na memória temporária. Use list_chats para ver as conversas liberadas.",
      false,
      "search",
    );
    if (!user) return noReadable();
    let filter: { tags: string[]; match: TagsMatchMode } | null = null;
    if (options && (options.tags !== undefined || options.tagsMatch !== undefined)) {
      filter = validateTagFilter(options.tags, options.tagsMatch);
    }
    if (filter) {
      const { groups } = await this.loadConversationGroups(userId);
      const { tags: allTags, tagsByHash } = await this.loadAllUserChatTags(userId);
      const resolved = this.resolveTagFilterNames(allTags, filter.tags);
      const matched = this.matchedGroupsForTagFilter(
        groups,
        tagsByHash,
        resolved.tagIds,
        resolved.unknownTags,
        filter.match,
      );
      if (matched.length === 0) return noReadable();
      const allowedHashes = new Set<string>();
      for (const item of matched) {
        for (const hash of item.group.hashes) allowedHashes.add(hash);
      }
      const entries = await this.messages.listUser(userId);
      if (entries.some((entry) => allowedHashes.has(entry.chatHash))) {
        return this.buildEmptyExplanation(
          "no_match",
          "Nenhuma mensagem na memória temporária contém esse termo.",
          false,
          "search",
        );
      }
      let latestChat: ChatRow | null = null;
      let latestActivityMs: number | null = null;
      for (const item of matched) {
        let groupActivityMs: number | null = null;
        for (const row of item.group.rows) {
          const raw = row.chat.last_message_at;
          if (raw === null || raw === undefined) continue;
          const ms = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
          if (!Number.isFinite(ms)) continue;
          if (groupActivityMs === null || ms > groupActivityMs) groupActivityMs = ms;
        }
        if (groupActivityMs !== null && (latestActivityMs === null || groupActivityMs > latestActivityMs)) {
          latestActivityMs = groupActivityMs;
          latestChat = item.representative.chat;
        }
      }
      if (!latestChat) latestChat = matched[0]!.representative.chat;
      return this.explainEmptyChatCore(userId, user, latestChat, "search");
    }
    const chats = await this.readableChats(userId);
    if (chats.length === 0) return noReadable();
    const readableHashes = new Set(chats.map((chat) => this.jidHash(chat.jid)));
    const entries = await this.messages.listUser(userId);
    if (entries.some((entry) => readableHashes.has(entry.chatHash))) {
      return this.buildEmptyExplanation(
        "no_match",
        "Nenhuma mensagem na memória temporária contém esse termo.",
        false,
        "search",
      );
    }
    let latestChat: ChatRow | null = null;
    let latestActivityMs: number | null = null;
    for (const chat of chats) {
      const activityMs = await this.lastReadableActivityMs(userId, user, chat);
      if (activityMs !== null && (latestActivityMs === null || activityMs > latestActivityMs)) {
        latestActivityMs = activityMs;
        latestChat = chat;
      }
    }
    if (!latestChat) latestChat = chats[0]!;
    return this.explainEmptyChatCore(userId, user, latestChat, "search");
  }

  async sendMessage(userId: string, chatJid: string, text: string, replyToId?: string): Promise<{ id: string }> {
    const chat = await this.getChat(userId, chatJid);
    const chatHash = this.jidHash(chatJid);
    const hash = contentHash(text);
    const windowStart = new Date(Date.now() - this.config.sendWindowHours * HOUR_MS).toISOString();
    const recipients = await this.db.query<{ jid_hash: string }>(
      "SELECT DISTINCT jid_hash FROM send_log WHERE user_id = $1 AND content_hash = $2 AND sent_at >= $3",
      [userId, hash, windowStart],
    );
    const already = recipients.rows.some((row) => row.jid_hash === chatHash);
    assertCanSend({
      chatExists: Boolean(chat),
      permission: chat?.permission ?? null,
      distinctRecipientsInWindow: recipients.rows.length,
      alreadySentToThisChat: already,
      maxRecipients: this.config.maxRecipientsPerContent,
    });

    const account = await this.getAccount(userId);
    if (!account || account.status !== "connected") {
      throw new SendBlockedError("WhatsApp desconectado.", "unknown_chat");
    }

    let replyTo: { stanzaId: string; participant: string } | undefined;
    if (replyToId) {
      const original = await this.messages.get(userId, chatHash, replyToId);
      const decoded = original ? this.decode(original) : null;
      if (decoded) {
        replyTo = {
          stanzaId: decoded.waId,
          participant: decoded.senderJid || chatJid,
        };
      }
    }

    // O JID real vem de chats.jid_enc, descriptografado só aqui em memória.
    const targetJid = chat!.jid;
    const sent = await this.wuzapi.sendText(this.accountToken(account), {
      phone: targetJid,
      body: text,
      replyTo,
    });
    await this.db.query(
      "INSERT INTO send_log (id, user_id, jid_hash, content_hash, sent_at) VALUES ($1,$2,$3,$4,NOW())",
      [randomId(), userId, chatHash, hash],
    );
    await this.ingestParsed(userId, {
      waId: sent.id || randomId(),
      chatJid: targetJid,
      senderJid: "me",
      senderName: "Você",
      fromMe: true,
      isGroup: isGroupJid(targetJid),
      kind: "text",
      text,
      sentAt: new Date(),
      media: null,
    });
    return { id: sent.id };
  }

  /**
   * Envio de imagem/PDF já validado e reencodificado pelo pipeline de mídia.
   * Fica fino de propósito: trava de destinatários por hash do arquivo final,
   * conta conectada, chamada ao WuzAPI, registro só do hash e ingestão sem bytes.
   */
  async sendMedia(
    userId: string,
    chatJid: string,
    input: {
      bytes: Buffer;
      mimeType: OutgoingMediaMime;
      caption?: string | null;
      fileName?: string | null;
      onWuzapiCall?: () => void;
    },
  ): Promise<{ id: string }> {
    const chat = await this.getChat(userId, chatJid);
    const chatHash = this.jidHash(chatJid);
    const hash = mediaContentHash(input.bytes);
    const windowStart = new Date(Date.now() - 24 * HOUR_MS).toISOString();
    const recipients = await this.db.query<{ jid_hash: string }>(
      "SELECT DISTINCT jid_hash FROM send_log WHERE user_id = $1 AND content_hash = $2 AND sent_at >= $3",
      [userId, hash, windowStart],
    );
    const already = recipients.rows.some((row) => row.jid_hash === chatHash);
    assertCanSend({
      chatExists: Boolean(chat),
      permission: chat?.permission ?? null,
      distinctRecipientsInWindow: recipients.rows.length,
      alreadySentToThisChat: already,
      maxRecipients: this.config.maxRecipientsPerContent,
      media: true,
    });

    const account = await this.getAccount(userId);
    if (!account || account.status !== "connected") {
      throw new SendBlockedError("WhatsApp desconectado.", "unknown_chat");
    }

    const targetJid = chat!.jid;
    const token = this.accountToken(account);
    const caption = input.caption ?? "";
    input.onWuzapiCall?.();
    const sent = input.mimeType === "application/pdf"
      ? await this.wuzapi.sendDocument(token, {
        phone: targetJid,
        document: `data:application/pdf;base64,${input.bytes.toString("base64")}`,
        fileName: input.fileName || "arquivo.pdf",
        mimeType: "application/pdf",
        caption,
      })
      : await this.wuzapi.sendImage(token, {
        phone: targetJid,
        image: `data:${input.mimeType};base64,${input.bytes.toString("base64")}`,
        caption,
      });
    await this.db.query(
      "INSERT INTO send_log (id, user_id, jid_hash, content_hash, sent_at) VALUES ($1,$2,$3,$4,NOW())",
      [randomId(), userId, chatHash, hash],
    );
    const kind = input.mimeType === "application/pdf" ? "document" : "image";
    await this.ingestParsed(userId, {
      waId: sent.id || randomId(),
      chatJid: targetJid,
      senderJid: "me",
      senderName: "Você",
      fromMe: true,
      isGroup: isGroupJid(targetJid),
      kind,
      text: caption.trim() || (kind === "document" ? "Documento enviado" : "Imagem enviada"),
      sentAt: new Date(),
      media: null,
    });
    return { id: sent.id };
  }

  /** Grava uma linha de telemetria MCP (somente metadados operacionais). */
  async logMcpCall(entry: McpCallLogEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO mcp_call_log
        (user_id, client_id, client_name, tool_name, outcome, error_code, latency_ms, result_count, is_group, retention_hours, sync_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        entry.userId,
        entry.clientId,
        entry.clientName,
        entry.toolName,
        entry.outcome,
        entry.errorCode,
        entry.latencyMs,
        entry.resultCount,
        entry.isGroup,
        entry.retentionHours,
        entry.syncStatus,
      ],
    );
  }

  /**
   * Resumo de uso do MCP para o popover do status do número.
   * Contagens na janela dos últimos "days" dias; a última chamada considera todo o histórico guardado (até 90 dias).
   * Só lê metadados; devolve zeros/null quando não há linhas ou se a consulta falhar.
   */
  async getMcpUsageSummary(userId: string, days = 7): Promise<McpUsageSummary> {
    const windowDays = Number.isFinite(days) && days > 0 ? days : 7;
    const since = new Date(Date.now() - windowDays * 24 * HOUR_MS).toISOString();
    const empty: McpUsageSummary = {
      queries7d: 0,
      sentMessages7d: 0,
      totalCalls7d: 0,
      lastCallAt: null,
      lastClientName: null,
    };
    try {
      const counts = await this.db.query<{ queries: string | number; sent: string | number; total: string | number }>(
        `SELECT
           COUNT(*) FILTER (WHERE created_at >= $2 AND tool_name IN ('list_chats', 'get_messages', 'search_messages', 'sync_chat_history', 'get_media')) AS queries,
           COUNT(*) FILTER (WHERE created_at >= $2 AND tool_name = 'send_message' AND outcome = 'ok') AS sent,
           COUNT(*) FILTER (WHERE created_at >= $2) AS total
         FROM mcp_call_log
         WHERE user_id = $1`,
        [userId, since],
      );
      const last = await this.db.query<{ created_at: Date | string; client_name: string | null }>(
        "SELECT created_at, client_name FROM mcp_call_log WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
        [userId],
      );
      const row = counts.rows[0];
      const lastRow = last.rows[0];
      const lastAt = lastRow ? new Date(lastRow.created_at) : null;
      return {
        queries7d: Number(row?.queries ?? 0) || 0,
        sentMessages7d: Number(row?.sent ?? 0) || 0,
        totalCalls7d: Number(row?.total ?? 0) || 0,
        lastCallAt: lastAt && !Number.isNaN(lastAt.getTime()) ? lastAt : null,
        lastClientName: lastRow?.client_name?.trim() ? lastRow.client_name.trim() : null,
      };
    } catch {
      return empty;
    }
  }

  /** Nome do cliente OAuth (definido pelo próprio assistente no registro DCR), para saber qual assistente chamou. */
  async getOAuthClientName(clientId: string): Promise<string | null> {
    const result = await this.db.query<{ client_name: string | null }>(
      "SELECT client_name FROM oauth_clients WHERE client_id = $1",
      [clientId],
    );
    return result.rows[0]?.client_name ?? null;
  }

  /** Apaga telemetria MCP mais antiga que a retenção (padrão 90 dias). Devolve quantas linhas saíram. */
  async pruneOldMcpCallLogs(retentionDays = 90): Promise<number> {
    const days = Number.isFinite(retentionDays) && retentionDays > 0 ? Math.trunc(retentionDays) : 90;
    const cutoff = new Date(Date.now() - days * 24 * HOUR_MS).toISOString();
    const result = await this.db.query<{ id: string }>(
      "DELETE FROM mcp_call_log WHERE created_at < $1 RETURNING id",
      [cutoff],
    );
    return result.rows.length;
  }

  /** Apaga âncoras pendentes antigas (conversas que nunca foram criadas). */
  async pruneOldPendingSyncAnchors(retentionDays = PENDING_ANCHOR_RETENTION_DAYS): Promise<number> {
    const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : PENDING_ANCHOR_RETENTION_DAYS;
    const cutoff = new Date(Date.now() - days * 24 * HOUR_MS).toISOString();
    try {
      const result = await this.db.query<{ chat_hash: string }>(
        "DELETE FROM pending_sync_anchors WHERE updated_at < $1 RETURNING chat_hash",
        [cutoff],
      );
      return result.rows.length;
    } catch {
      return 0;
    }
  }

  async purgeExpired(): Promise<number> {
    await this.pruneOldPendingSyncAnchors();
    return this.messages.purgeExpired(Date.now());
  }

  async findAccountByWebhookSecret(secret: string): Promise<AccountRow | null> {
    const hash = sha256Hex(secret);
    const result = await this.db.query<AccountRow>("SELECT * FROM wa_accounts WHERE webhook_secret_hash = $1", [hash]);
    return result.rows[0] ?? null;
  }

  /**
   * Atualiza a lista de conversas a partir do WuzAPI. Com o histórico do WuzAPI
   * desligado (history=0) esse endpoint responde vazio; as conversas passam a
   * surgir pelos eventos de mensagem recebidos no webhook.
   */
  async syncConversations(userId: string, options: { forceGroups?: boolean; forceContacts?: boolean } = {}): Promise<void> {
    const account = await this.getAccount(userId);
    if (!account) return;
    const token = this.accountToken(account);
    const conversations = await this.wuzapi.conversations(token, 20);
    for (const conversation of conversations) {
      const isGroup = isGroupJid(conversation.chatJid);
      await this.upsertChat(userId, {
        jid: conversation.chatJid,
        isGroup,
        at: conversation.timestamp ? new Date(conversation.timestamp) : new Date(),
        // Em grupos o nome vem de /group/list; /chat/conversations não traz nomes.
        name: isGroup ? null : conversation.name ?? null,
      });
    }
    await this.syncGroupNames(userId, token, options.forceGroups ?? false);
    await this.syncContactNames(userId, token, options.forceContacts ?? false);
  }

  /**
   * Busca os assuntos dos grupos em /group/list e grava o nome completo.
   * Limitado a uma consulta por conta a cada GROUP_NAMES_TTL_MS, exceto quando
   * ainda há grupo sem nome (repete no máximo a cada GROUP_NAMES_RETRY_MS).
   */
  private readonly groupNamesSyncedAt = new Map<string, number>();

  async syncGroupNames(userId: string, token?: string, force = false): Promise<void> {
    if (!token) {
      const account = await this.getAccount(userId);
      if (!account) return;
      token = this.accountToken(account);
    }
    const now = Date.now();
    const last = this.groupNamesSyncedAt.get(userId);
    if (!force && last !== undefined) {
      const age = now - last;
      if (age < GROUP_NAMES_RETRY_MS) return;
      if (age < GROUP_NAMES_TTL_MS && !(await this.hasUnnamedGroups(userId))) return;
    }
    this.groupNamesSyncedAt.set(userId, now);
    let groups: Array<{ jid: string; name: string }>;
    try {
      groups = await this.wuzapi.listGroups(token);
    } catch {
      return;
    }
    for (const group of groups) {
      if (!isGroupJid(group.jid)) continue;
      const existing = await this.getChat(userId, group.jid);
      // Não cria grupo novo sem nome e sem conversa conhecida.
      if (!existing && !group.name) continue;
      await this.upsertChat(userId, {
        jid: group.jid,
        isGroup: true,
        at: existing ? undefined : new Date(),
        name: group.name || null,
      });
    }
    // Grupos que continuam sem nome (grupo sem assunto, ou /group/list falhou por rate limit):
    // consulta /group/info individualmente, com limite por rodada e espera por grupo.
    await this.resolveUnnamedGroupsViaInfo(userId, token);
  }

  /**
   * Grupos reais (@g.us) da conta que ainda estão sem nome. Ignora Status/listas de
   * transmissão gravados como grupo, que nunca terão nome e fariam a sincronização
   * repetir /group/list a cada minuto para sempre.
   */
  private async listUnnamedGroupChats(userId: string): Promise<ChatRow[]> {
    const result = await this.db.query<ChatDbRow>(
      "SELECT " + CHAT_COLUMNS + " FROM chats WHERE user_id = $1 AND is_group = TRUE AND (name IS NULL OR name = '')",
      [userId],
    );
    return result.rows
      .map((row) => this.toChat(row))
      .filter((chat): chat is ChatRow => chat !== null && isGroupJid(chat.jid));
  }

  private async hasUnnamedGroups(userId: string): Promise<boolean> {
    return (await this.listUnnamedGroupChats(userId)).length > 0;
  }

  /** Última tentativa de /group/info por grupo (chave userId|jid), para não repetir consultas. */
  private readonly groupInfoAttemptedAt = new Map<string, number>();

  private async resolveUnnamedGroupsViaInfo(userId: string, token: string): Promise<void> {
    const unnamed = await this.listUnnamedGroupChats(userId);
    if (unnamed.length === 0) return;
    const now = Date.now();
    const due = unnamed
      .filter((chat) => {
        const last = this.groupInfoAttemptedAt.get(userId + "|" + chat.jid);
        return last === undefined || now - last >= GROUP_INFO_RETRY_MS;
      })
      .slice(0, GROUP_INFO_MAX_PER_SYNC);
    if (due.length === 0) return;

    let contactNames: Map<string, string> | null = null;
    const ownPhone = this.accountPhone(await this.getAccount(userId));
    for (const chat of due) {
      this.groupInfoAttemptedAt.set(userId + "|" + chat.jid, now);
      const info = await this.wuzapi.getGroupInfo(token, chat.jid);
      if (!info) continue;
      this.identity.rememberGroup(userId, chat.jid, info.participants, Date.now());
      let name = sanitizeChatName(info.name);
      if (!name) {
        // Grupo sem assunto: o WhatsApp mostra os nomes dos participantes. Faz o mesmo,
        // usando os nomes já salvos dos contatos (DisplayName do participante costuma vir vazio).
        if (!contactNames) contactNames = await this.contactNamesByPhone(userId);
        name = participantsLabel(info.participants, contactNames, ownPhone);
      }
      if (!name) continue;
      await this.upsertChat(userId, { jid: chat.jid, isGroup: true, name });
    }
  }

  /** Nome salvo de cada contato individual, indexado pelo telefone. */
  private async contactNamesByPhone(userId: string): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const chat of await this.listIndividualChats(userId)) {
      const phone = phoneFromJid(chat.jid);
      const name = sanitizeChatName(chat.name);
      if (phone && name) names.set(phone, name.replace(/\s*\((?:você|voce)\)\s*$/i, "").trim() || name);
    }
    return names;
  }

  /**
   * Sincroniza contatos individuais de GET /user/contacts do WuzAPI.
   *
   * - Importa por padrão (sem opção/toggle) todos os contatos válidos
   *   @s.whatsapp.net com nome, como conversas em só leitura e sem mensagem.
   *   Contatos @lid NUNCA são importados em massa (o WuzAPI tem milhares de
   *   entradas @lid sem nome); eles só enriquecem conversas @lid já existentes.
   * - Resolve o @lid da própria conta via GET /user/lid/<telefone> e funde o
   *   chat consigo mesmo no JID real do telefone, sem duplicar a conversa.
   */
  private readonly contactNamesSyncedAt = new Map<string, number>();

  async syncContactNames(userId: string, token?: string, force = false): Promise<void> {
    const account = await this.getAccount(userId);
    if (!account) return;
    if (!token) token = this.accountToken(account);
    const now = Date.now();
    const last = this.contactNamesSyncedAt.get(userId);
    if (!force && last !== undefined) {
      const age = now - last;
      if (age < CONTACT_NAMES_RETRY_MS) return;
      if (age < CONTACT_NAMES_TTL_MS && !(await this.hasUnnamedIndividuals(userId))) return;
    }
    let contacts: Array<{ jid: string; name: string; source?: "agenda" | "push" }>;
    try {
      contacts = await this.wuzapi.listContacts(token);
    } catch {
      // Falha de rede/API não conta como sincronização: o próximo poll tenta de novo.
      return;
    }

    const chats = await this.listIndividualChats(userId);
    const ownPhone = this.accountPhone(account);
    if (ownPhone) this.identity.rememberOwnerPhone(userId, ownPhone);
    const ownerPhoneJid = ownPhone ? normalizeChatJid(`${ownPhone}@s.whatsapp.net`) : null;
    const byJid = new Map<string, string>();

    if (contacts.length > 0) {
      for (const contact of contacts) {
        const normalized = normalizeChatJid(contact.jid);
        const name = sanitizeChatName(contact.name);
        if (normalized && name) {
          byJid.set(normalized, name);
          this.identity.rememberName(
            userId,
            normalized,
            name,
            contact.source === "push" ? NAME_RANK_PUSH_AGENDA : NAME_RANK_AGENDA,
          );
        }
      }

      // 1. Enriquece apenas conversas já existentes (individuais e @lid).
      for (const chat of chats) {
        // O chat do dono tem rótulo próprio ("<nome> (você)") e nunca é sobrescrito pela agenda.
        if (ownerPhoneJid && normalizeChatJid(chat.jid) === ownerPhoneJid) continue;
        const contactName = byJid.get(normalizeChatJid(chat.jid));
        if (!contactName) continue;
        // Atualiza se ainda não há nome ou se o nome atual difere do salvo na agenda.
        if (!chat.name || chat.name.trim() !== contactName) {
          await this.upsertChat(userId, { jid: chat.jid, isGroup: false, name: contactName });
        }
      }

      // 2. Importa a agenda individual por padrão (rápido, em blocos de 200).
      const user = await this.getUser(userId);
      if (user) {
        const imports = [...byJid.entries()]
          .filter(([jid]) => jid !== ownerPhoneJid && this.isImportableContactJid(jid))
          .map(([jid, name]) => ({ jid, name }));
        await this.importContacts(userId, user.permission_mode, imports);
      }

      // Só marca como sincronizado depois de aplicar uma lista não vazia; uma
      // resposta vazia (WuzAPI ainda subindo) é retentada no próximo poll.
      this.contactNamesSyncedAt.set(userId, now);
    }

    // 3. Funde o chat da própria conta (@lid) no JID real do telefone. Roda
    // mesmo quando a agenda veio vazia, para nunca deixar o self-chat duplicado.
    if (!ownPhone) return;
    const ownLid = await this.wuzapi.getLidForPhone(token, ownPhone);
    if (!ownLid) return;
    this.identity.rememberOwnerLid(userId, ownPhone, ownLid, Date.now());
    const normalizedOwnLid = normalizeChatJid(ownLid);
    const lidChat = chats.find((chat) => isLidJid(chat.jid) && normalizeChatJid(chat.jid) === normalizedOwnLid);
    if (!lidChat) return;
    const phoneChat = await this.getChat(userId, ownerPhoneJid!);
    const ownerLabel = selfChatLabel(
      ownerPhoneJid ? byJid.get(ownerPhoneJid) : undefined,
      phoneChat?.name,
      lidChat.name,
    );
    await this.mergeLidChatIntoPhone(userId, lidChat, ownPhone, ownerLabel);
  }

  /** JID @s.whatsapp.net com parte numérica plausível (ignora grupos, @lid, broadcast). */
  private isImportableContactJid(jid: string): boolean {
    const normalized = normalizeChatJid(jid);
    const suffix = "@s.whatsapp.net";
    if (!normalized.endsWith(suffix)) return false;
    return /^\d{10,15}$/.test(normalized.slice(0, -suffix.length));
  }

  /**
   * Importa contatos em blocos de 200 com INSERT multi-linha. Nomes que são só
   * telefone são descartados antes do INSERT (nunca guardar telefone em texto
   * claro em chats.name), assim como conflitos nunca tocam em permissão nem em
   * last_message_at; só atualizam o nome quando o da agenda é não vazio.
   */
  private async importContacts(
    userId: string,
    mode: PermissionMode,
    contacts: Array<{ jid: string; name: string }>,
  ): Promise<void> {
    const safeContacts = new Map<string, string>();
    for (const contact of contacts) {
      const jid = normalizeChatJid(contact.jid);
      const name = sanitizeChatName(contact.name);
      if (!jid || !name) continue;
      safeContacts.set(jid, name);
    }
    if (safeContacts.size === 0) return;
    const permission = initialPermission(mode, false);
    const CHUNK_SIZE = 200;
    const entries = [...safeContacts.entries()];
    for (let start = 0; start < entries.length; start += CHUNK_SIZE) {
      const chunk = entries.slice(start, start + CHUNK_SIZE);
      const values: unknown[] = [];
      const rows = chunk.map(([jid, name], index) => {
        const base = index * 7;
        values.push(
          userId,
          this.jidHash(jid),
          encryptText(this.key, jid),
          name,
          false,
          permission,
          null,
        );
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`;
      });
      await this.db.transaction(async (tx) => {
        // Serializa com a gravação de âncoras pendentes para não perdê-las na corrida com o INSERT.
        await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
        await tx.query(
          `INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at)
           VALUES ${rows.join(", ")}
           ON CONFLICT (user_id, jid_hash) DO UPDATE SET name = EXCLUDED.name
           WHERE EXCLUDED.name IS NOT NULL AND EXCLUDED.name <> ''`,
          values,
        );
      });
      await this.reconcilePendingAnchors(userId, chunk.map(([jid]) => jid), { pendingOnly: true });
    }
  }

  /**
   * Funde o chat @lid da própria conta no chat do telefone real: mantém a
   * mensagem mais recente, preserva permissão não padrão, migra o send_log e as
   * mensagens em cache e remove a linha @lid — tudo numa transação — para o
   * usuário nunca ver uma conversa duplicada ou um número falso.
   */
  private async mergeLidChatIntoPhone(
    userId: string,
    lidChat: ChatRow,
    phone: string,
    name: string,
  ): Promise<void> {
    await this.flushPendingTagAliases(userId);
    const phoneJid = normalizeChatJid(`${phone}@s.whatsapp.net`);
    const phoneHash = this.jidHash(phoneJid);
    const lidHash = this.jidHash(lidChat.jid);
    const relatedHashes = Array.from(
      new Set(this.relatedChatJids(userId, phoneJid, lidChat.jid).map((jid) => this.jidHash(jid))),
    ).sort();
    const redisAnchors = await Promise.all(relatedHashes.map((hash) => this.readRedisAnchor(userId, hash)));
    const user = await this.getUser(userId);
    const hours = normalizeRetentionHours(user?.retention_hours);
    await this.copyCachedMessages(userId, lidHash, phoneHash, hours);
    await this.db.transaction(async (tx) => {
      const userResult = await tx.query<{ permission_mode: PermissionMode }>(
        "SELECT permission_mode FROM users WHERE id = $1 FOR UPDATE",
        [userId],
      );
      const mode: PermissionMode = userResult.rows[0]?.permission_mode ?? "except_blocked";
      const rows = await tx.query<{
        jid_hash: string;
        permission: ChatPermission;
        last_message_at: Date | string | null;
        sync_anchor_enc: string | null;
      }>(
        `SELECT jid_hash, permission, last_message_at, sync_anchor_enc
         FROM chats WHERE user_id = $1 AND jid_hash IN ($2, $3)
         ORDER BY jid_hash FOR UPDATE`,
        [userId, phoneHash, lidHash],
      );
      const pendingPlaceholders = relatedHashes.map((_, i) => `$${i + 2}`).join(", ");
      const pendingRows = await tx.query<PendingAnchorRow>(
        `SELECT chat_hash, anchor_enc
         FROM pending_sync_anchors WHERE user_id = $1 AND chat_hash IN (${pendingPlaceholders})
         ORDER BY chat_hash FOR UPDATE`,
        [userId, ...relatedHashes],
      );
      const phoneRow = rows.rows.find((row) => row.jid_hash === phoneHash);
      const lidRow = rows.rows.find((row) => row.jid_hash === lidHash);
      const lastMessageAt = latestTimestamp(
        phoneRow?.last_message_at ?? null,
        lidRow?.last_message_at ?? lidChat.last_message_at,
      );
      const permission = phoneRow && phoneRow.permission !== "read"
        ? phoneRow.permission
        : lidRow?.permission ?? lidChat.permission;
      const readable = canRead(mode, { jid: phoneJid, isGroup: false, permission });
      const latest = readable
        ? this.newestAnchor([
            this.parsePersistedAnchor(phoneRow?.sync_anchor_enc),
            this.parsePersistedAnchor(lidRow?.sync_anchor_enc),
            ...pendingRows.rows.map((row) => this.parsePersistedAnchor(row.anchor_enc)),
            ...redisAnchors,
          ])
        : null;
      const anchorEnc = latest ? this.encodePersistedAnchor(latest) : null;
      if (phoneRow) {
        await tx.query(
          "UPDATE chats SET name = $3, permission = $4, last_message_at = $5, sync_anchor_enc = $6 WHERE user_id = $1 AND jid_hash = $2",
          [userId, phoneHash, name, permission, lastMessageAt, anchorEnc],
        );
      } else {
        await tx.query(
          `INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at, sync_anchor_enc)
           VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7)
           ON CONFLICT (user_id, jid_hash) DO UPDATE SET name = EXCLUDED.name, permission = EXCLUDED.permission, last_message_at = EXCLUDED.last_message_at, sync_anchor_enc = EXCLUDED.sync_anchor_enc`,
          [userId, phoneHash, encryptText(this.key, phoneJid), name, permission, lastMessageAt, anchorEnc],
        );
      }
      await tx.query(
        "UPDATE send_log SET jid_hash = $3 WHERE user_id = $1 AND jid_hash = $2",
        [userId, lidHash, phoneHash],
      );
      // Preserva todas as tags do @lid no telefone (inclusive se a união passar de 8).
      await tx.query(
        `INSERT INTO chat_tags (user_id, jid_hash, tag_id, created_by, created_by_client_name, created_at)
         SELECT user_id, $3, tag_id, created_by, created_by_client_name, created_at
         FROM chat_tags WHERE user_id = $1 AND jid_hash = $2
         ON CONFLICT (user_id, jid_hash, tag_id) DO NOTHING`,
        [userId, lidHash, phoneHash],
      );
      const aliasRows = await tx.query<{ jid_hash: string; alias_jid_hash: string }>(
        `SELECT jid_hash, alias_jid_hash FROM chat_tag_aliases
         WHERE user_id = $1 AND (jid_hash IN ($2, $3) OR alias_jid_hash IN ($2, $3))
         FOR UPDATE`,
        [userId, lidHash, phoneHash],
      );
      const aliasNeighbors = new Set<string>();
      for (const row of aliasRows.rows) {
        if (row.jid_hash === lidHash && row.alias_jid_hash !== phoneHash) aliasNeighbors.add(row.alias_jid_hash);
        if (row.alias_jid_hash === lidHash && row.jid_hash !== phoneHash) aliasNeighbors.add(row.jid_hash);
        if (row.jid_hash === phoneHash && row.alias_jid_hash !== lidHash) aliasNeighbors.add(row.alias_jid_hash);
        if (row.alias_jid_hash === phoneHash && row.jid_hash !== lidHash) aliasNeighbors.add(row.jid_hash);
      }
      await tx.query(
        `DELETE FROM chat_tag_aliases
         WHERE user_id = $1 AND (jid_hash IN ($2, $3) OR alias_jid_hash IN ($2, $3))`,
        [userId, lidHash, phoneHash],
      );
      for (const neighbor of aliasNeighbors) {
        if (neighbor === phoneHash || neighbor === lidHash) continue;
        await tx.query(
          `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash)
           VALUES ($1, $2, $3), ($1, $3, $2)
           ON CONFLICT (user_id, jid_hash, alias_jid_hash) DO NOTHING`,
          [userId, neighbor, phoneHash],
        );
      }
      await tx.query(
        "DELETE FROM chats WHERE user_id = $1 AND jid_hash = $2",
        [userId, lidHash],
      );
      await this.deletePendingRows(tx, userId, relatedHashes);
    });
  }

  /** Copia mensagens vivas do cache de um JID para outro (self-chat @lid -> telefone). */
  private async copyCachedMessages(userId: string, fromHash: string, toHash: string, hours: RetentionHours): Promise<void> {
    if (fromHash === toHash) return;
    const originCap = this.perChatCap(hours, userId, fromHash);
    const entries = await this.messages.listChat(userId, fromHash, originCap);
    // Se a origem tem o extra sob demanda, o destino precisa da mesma marca para o put
    // não cortar o histórico no cap base (nem derrubar o extra na próxima gravação).
    const marked = this.onDemandChats.get(userId);
    const until = marked?.get(fromHash);
    if (marked && until !== undefined) {
      marked.set(toHash, Math.max(marked.get(toHash) ?? 0, until));
    }
    const writeCap = Math.max(originCap, this.perChatCap(hours, userId, toHash));
    for (const entry of entries) {
      await this.messages.put(
        {
          userId,
          chatHash: toHash,
          waId: entry.waId,
          payload: entry.payload,
          sentAtMs: entry.sentAtMs,
          expiresAtMs: entry.expiresAtMs,
        },
        writeCap,
      );
    }
  }

  private async hasUnnamedIndividuals(userId: string): Promise<boolean> {
    const result = await this.db.query<{ one: number }>(
      "SELECT 1 AS one FROM chats WHERE user_id = $1 AND is_group = FALSE AND (name IS NULL OR name = '') LIMIT 1",
      [userId],
    );
    return result.rows.length > 0;
  }

  /**
   * Grava um feedback com as travas anti-spam por usuário (compartilhadas entre painel e MCP):
   * no máximo 5 por hora e 20 por dia, e recusa texto idêntico do mesmo usuário nas últimas 24h.
   * A linha do usuário é travada (FOR UPDATE) para que envios simultâneos não furem os limites.
   * O e-mail gravado é o da conta no momento do envio.
   */
  async submitFeedback(input: {
    userId: string;
    text: unknown;
    sentiment?: unknown;
    source: FeedbackSource;
    clientName?: string | null;
  }): Promise<FeedbackResult> {
    // Serializa por usuário dentro do processo (o banco de teste em processo único
    // compartilha uma conexão); entre processos, o FOR UPDATE abaixo serializa.
    const previous = this.feedbackLocks.get(input.userId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => current);
    this.feedbackLocks.set(input.userId, chained);
    await previous;
    try {
      return await this.submitFeedbackLocked(input);
    } finally {
      release();
      if (this.feedbackLocks.get(input.userId) === chained) this.feedbackLocks.delete(input.userId);
    }
  }

  private async submitFeedbackLocked(input: {
    userId: string;
    text: unknown;
    sentiment?: unknown;
    source: FeedbackSource;
    clientName?: string | null;
  }): Promise<FeedbackResult> {
    const text = sanitizeFeedbackText(input.text);
    const invalid = validateFeedbackText(text);
    if (invalid) return feedbackError(invalid);
    const sentiment = parseFeedbackSentiment(input.sentiment);
    if (!sentiment.ok) return feedbackError("invalid_sentiment");
    const clientName = input.clientName ? input.clientName.trim().slice(0, 120) || null : null;
    return this.db.transaction(async (tx) => {
      const user = await tx.query<{ email: string }>("SELECT email FROM users WHERE id = $1 FOR UPDATE", [input.userId]);
      const email = user.rows[0]?.email;
      if (!email) throw new Error("Usuário do feedback não encontrado");
      const counts = await tx.query<{ last_hour: string | number; last_day: string | number; duplicate: string | number }>(
        `SELECT
           COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour') AS last_hour,
           COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') AS last_day,
           COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours' AND text = $2) AS duplicate
         FROM feedback WHERE user_id = $1`,
        [input.userId, text],
      );
      const row = counts.rows[0];
      if (Number(row?.last_day ?? 0) >= FEEDBACK_MAX_PER_DAY) return feedbackError("rate_limited_day");
      if (Number(row?.last_hour ?? 0) >= FEEDBACK_MAX_PER_HOUR) return feedbackError("rate_limited_hour");
      if (Number(row?.duplicate ?? 0) > 0) return feedbackError("duplicate");
      const id = randomId();
      await tx.query(
        `INSERT INTO feedback (id, user_id, email, text, sentiment, source, client_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, input.userId, email, text, sentiment.value, input.source, input.source === "mcp" ? clientName : null],
      );
      return { ok: true, id };
    });
  }
}

/**
 * Rótulo do chat da própria conta: "<nome> (você)". Usa, em ordem, o nome da
 * agenda, o nome atual do telefone e o nome atual do @lid, para que o sufixo
 * "(você)" nunca seja perdido e um PushName conhecido nunca vire "Você".
 */
function selfChatLabel(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const safe = sanitizeChatName(candidate);
    if (!safe) continue;
    const base = safe.replace(/\s*\((?:você|voce)\)\s*$/i, "").trim();
    if (!base) continue;
    const normalized = base.toLowerCase();
    if (normalized === "você" || normalized === "voce") continue;
    return `${base} (você)`;
  }
  return "Você";
}

/** Maior timestamp entre duas datas (Date/ISO), devolvido em ISO; null se ambas vazias. */
function latestTimestamp(
  first: Date | string | null | undefined,
  second: Date | string | null | undefined,
): string | null {
  const toTime = (value: Date | string | null | undefined): number | null => {
    if (!value) return null;
    const time = (value instanceof Date ? value : new Date(value)).getTime();
    return Number.isNaN(time) ? null : time;
  };
  const firstTime = toTime(first);
  const secondTime = toTime(second);
  const latest = firstTime === null
    ? secondTime
    : secondTime === null
      ? firstTime
      : Math.max(firstTime, secondTime);
  return latest === null ? null : new Date(latest).toISOString();
}

export const GROUP_NAMES_TTL_MS = 10 * 60 * 1000;
export const GROUP_NAMES_RETRY_MS = 60 * 1000;
/** Espera mínima antes de consultar /group/info de novo para o mesmo grupo sem nome. */
export const GROUP_INFO_RETRY_MS = 6 * 60 * 60 * 1000;
/** Máximo de consultas /group/info por sincronização, para não provocar rate limit. */
export const GROUP_INFO_MAX_PER_SYNC = 5;
export const CONTACT_NAMES_TTL_MS = 10 * 60 * 1000;
export const CONTACT_NAMES_RETRY_MS = 60 * 1000;
/** TTL do diretório de identidade em memória temporária do processo. */
export const IDENTITY_TTL_MS = 15 * 60 * 1000;
/** Espera após falha de rede na resolução de identidade antes de tentar de novo. */
export const IDENTITY_RETRY_MS = 60 * 1000;
/** TTL dos participantes de grupo aprendidos via /group/info. */
export const GROUP_PARTICIPANT_TTL_MS = 20 * 60 * 1000;
/** Máximo de GET /group/info por usuário por minuto para identidade. */
export const GROUP_INFO_IDENTITY_MAX_PER_MINUTE = 6;
/** Máximo de GET /user/lid por passagem de resolução (dono primeiro). */
export const IDENTITY_LID_MAX_PER_PASS = 5;

/**
 * Rótulo de grupo sem assunto a partir dos participantes, como o WhatsApp faz:
 * "Alberto, André e Carlos" (até 3 nomes; o restante vira "e mais N").
 * Ignora o próprio dono da conta e participantes sem nome conhecido.
 */
export function participantsLabel(
  participants: Array<{ phoneJid: string | null; displayName: string | null }>,
  contactNames: Map<string, string>,
  ownPhone: string | null,
): string | null {
  const own = ownPhone ? ownPhone.replace(/\D/g, "") : null;
  const names: string[] = [];
  for (const participant of participants) {
    const phone = phoneFromJid(participant.phoneJid);
    if (phone && own && phone === own) continue;
    const fromContacts = phone ? contactNames.get(phone) : undefined;
    const name = sanitizeChatName(fromContacts) ?? sanitizeChatName(participant.displayName);
    if (!name || names.includes(name)) continue;
    names.push(name);
  }
  if (names.length === 0) return null;
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  if (rest > 0) return shown.join(", ") + " e mais " + rest;
  if (shown.length === 1) return shown[0]!;
  return shown.slice(0, -1).join(", ") + " e " + shown[shown.length - 1]!;
}
