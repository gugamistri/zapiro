import type { AppConfig, ChatPermission, PermissionMode, RetentionHours } from "./config.js";
import { decryptText, encryptText, keyedHash, opaqueId, randomId, sha256Hex } from "./crypto.js";
import type { Db } from "./db.js";
import { parseHistorySyncEvent, parseMessageEvent, parsePushNameEvent, type ParsedMessage } from "./events.js";
import { MemoryMessageCache, type CachedEntry, type MessageCache, type TechnicalAnchor } from "./message-cache.js";
import { canRead, initialPermission } from "./permissions.js";
import { isBroadcastJid, isGroupJid, isLidJid, normalizeChatJid, phoneFromJid } from "./phone.js";
import { assertCanSend, contentHash, SendBlockedError } from "./send-guard.js";
import { transcribeAndDiscard, type Transcriber } from "./transcribe.js";
import { chatDisplayLabel, obfuscatePhone } from "./views/layout.js";
import type { MediaDescriptor, WuzapiClient } from "./wuzapi.js";

export const RETENTION_HOUR_OPTIONS: readonly RetentionHours[] = [1, 6, 24];

export function normalizeRetentionHours(value: unknown): RetentionHours {
  const n = Number(value);
  return n === 1 ? 1 : n === 6 ? 6 : 24;
}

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
  /** Consultas de leitura/sincronização (list_chats, get_messages, search_messages, sync_chat_history) na janela. */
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

/** Página da lista de conversas: itens prontos para a UI + contagens da aba. */
export interface ChatPageResult {
  items: Array<ChatRow & { opaqueId: string }>;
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
  limit?: number;
  offset?: number;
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
}

const USER_COLUMNS = "id, email, clerk_user_id, permission_mode, retention_hours";
const CHAT_COLUMNS = "user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at";
const HOUR_MS = 60 * 60 * 1000;
/** Validade de um pedido de HistorySync sob demanda aguardando o webhook. */
export const ON_DEMAND_REQUEST_TTL_MS = 60_000;
/** Mensagens além da retenção trazidas por sync_chat_history ficam 1h em RAM. */
export const ON_DEMAND_OLDER_TTL_MS = HOUR_MS;
/** Espera máxima da tool sync_chat_history pelo webhook HistorySync. */
export const ON_DEMAND_WAIT_MS = 10_000;
/** Máximo de conversas por clique no botão "Sincronizar histórico agora". */
export const SYNC_BUTTON_MAX_CHATS = 20;
const SYNC_BUTTON_SPACING_MS = 250;
/** Margem no limite por conversa para acomodar mensagens antigas pedidas sob demanda. */
export const ON_DEMAND_EXTRA_CAP = 200;

interface OnDemandRequest {
  chatJid: string;
  altChatJid: string | null;
  allowOlderThanRetention: boolean;
  expiresAtMs: number;
  arrived: boolean;
  imported: number;
  importedOlder: number;
  waiters: Array<() => void>;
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
    };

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
  readonly messages: MessageCache;

  constructor(
    readonly db: Db,
    readonly config: AppConfig,
    readonly wuzapi: WuzapiClient,
    readonly transcriber: Transcriber,
    messages?: MessageCache,
  ) {
    this.messages = messages ?? new MemoryMessageCache();
  }

  /** Fila por conta: serializa a importação do HistorySync com "apagar cache" e mudanças de privacidade. */
  private readonly userQueues = new Map<string, Promise<unknown>>();
  /**
   * Mensagens apagadas pelo usuário ("apagar cache" ou retenção reduzida) depois de enviadas.
   * Um HistorySync atrasado ou reenviado pelo WuzAPI não pode trazê-las de volta. Só em memória.
   */
  private readonly erasedMessages = new Map<string, Map<string, number>>();
  /** Pedidos de HistorySync sob demanda ativos, por conta. Só em memória. */
  private readonly onDemandRequests = new Map<string, OnDemandRequest[]>();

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
    const ttl = 24 * HOUR_MS;
    for (const entry of entries) erased.set(this.erasedKey(entry.chatHash, entry.waId), nowMs + ttl);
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
      await this.db.query(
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
    const result = await this.db.query<{ jid_hash: string }>(
      "UPDATE chats SET permission = $3 WHERE user_id = $1 AND jid_hash = $2 RETURNING jid_hash",
      [userId, this.jidHash(jid), permission],
    );
    return result.rows.length > 0;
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
      `UPDATE chats SET permission = $2 WHERE user_id = $1 ${scopeClause} RETURNING jid_hash`,
      [userId, permission],
    );
    return result.rows.length;
  }

  async setPermissionMode(userId: string, mode: PermissionMode): Promise<void> {
    await this.db.query("UPDATE users SET permission_mode = $2 WHERE id = $1", [userId, mode]);
  }

  /** Retenção do cache efêmero em horas (1, 6 ou 24). Reduzir recalcula e apaga o excedente na hora. */
  async setRetention(userId: string, hours: RetentionHours): Promise<number> {
    const normalized = normalizeRetentionHours(hours);
    return this.withUserQueue(userId, async () => {
      await this.db.query("UPDATE users SET retention_hours = $2 WHERE id = $1", [userId, normalized]);
      this.onDemandRequests.delete(userId);
      const before = await this.messages.listUser(userId, 1_000_000);
      const removed = await this.messages.retimeUser(userId, normalized * HOUR_MS, Date.now());
      if (removed > 0) {
        const alive = new Set((await this.messages.listUser(userId, 1_000_000)).map((e) => this.erasedKey(e.chatHash, e.waId)));
        this.rememberErased(userId, before.filter((e) => !alive.has(this.erasedKey(e.chatHash, e.waId))), Date.now());
      }
      return removed;
    });
  }

  async clearMessageCache(userId: string): Promise<number> {
    return this.withUserQueue(userId, async () => {
      const before = await this.messages.listUser(userId, 1_000_000);
      const removed = await this.messages.clearUser(userId);
      this.onDemandRequests.delete(userId);
      this.onDemandChats.delete(userId);
      this.rememberErased(userId, before, Date.now());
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
    const cached = includeMessageCache ? await this.messages.listUser(userId, 100_000) : [];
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
   * Com busca, filtra em memória pelo nome, rótulo exibido ou telefone 4+4.
   */
  async listChatsPage(userId: string, options: ChatPageOptions): Promise<ChatPageResult> {
    const isGroup = options.isGroup;
    const filter: ChatFilter = options.filter ?? "all";
    const requestedLimit = Number(options.limit ?? 40);
    const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.trunc(requestedLimit))) : 40;
    const requestedOffset = Number(options.offset ?? 0);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.trunc(requestedOffset)) : 0;
    const query = (options.query ?? "").trim().toLowerCase();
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
    if (!query) {
      const items = visible.slice(offset, offset + limit);
      return {
        items,
        total: visible.length,
        hasMore: offset + items.length < visible.length,
        nextOffset: offset + items.length,
        counts,
      };
    }
    const matched = visible.filter((chat) => {
      const label = chatDisplayLabel({ name: chat.name, jid: chat.jid, is_group: chat.is_group });
      return [
        chat.name ?? "",
        label,
        // @lid não é telefone: não participa da busca pela máscara 4+4.
        isLidJid(chat.jid) ? "" : obfuscatePhone(chat.jid),
      ].some((value) => value.toLowerCase().includes(query));
    });
    const total = matched.length;
    const page = matched.slice(offset, offset + limit);
    return {
      items: page,
      total,
      hasMore: offset + page.length < total,
      nextOffset: offset + page.length,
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

  async ingestParsed(userId: string, parsed: ParsedMessage): Promise<void> {
    // Status/listas de transmissão/canais não são conversas: nada é gravado (nem âncora).
    if (isBroadcastJid(parsed.chatJid)) return;
    const user = await this.getUser(userId);
    if (!user) return;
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
    // Âncora técnica (ID + direção + horário, sem conteúdo) mesmo para conversas bloqueadas,
    // para permitir sincronizar o histórico na hora em que a conversa for liberada.
    await this.rememberAnchor(userId, user, parsed.chatJid, {
      waId: parsed.waId,
      fromMe: parsed.fromMe,
      sentAtMs: parsed.sentAt.getTime(),
    });
    // Mensagens de conversas bloqueadas não entram no cache (economia de RAM e privacidade).
    const chat = await this.getChat(userId, parsed.chatJid);
    if (!chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return;
    }
    const hours = normalizeRetentionHours(user.retention_hours);
    const expiresAtMs = parsed.sentAt.getTime() + hours * HOUR_MS;
    const payload: CachedMessage = {
      chatJid: parsed.chatJid,
      waId: parsed.waId,
      senderJid: parsed.senderJid,
      senderName: parsed.senderName,
      fromMe: parsed.fromMe,
      kind: parsed.kind,
      text: parsed.text,
      media: parsed.media,
      sentAt: parsed.sentAt.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    await this.messages.put(
      {
        userId,
        chatHash: this.jidHash(parsed.chatJid),
        waId: parsed.waId,
        payload: encryptText(this.key, JSON.stringify(payload)),
        sentAtMs: parsed.sentAt.getTime(),
        expiresAtMs,
      },
      this.perChatCap(userId, this.jidHash(parsed.chatJid)),
    );
  }

  async ingestWebhookEvent(userId: string, event: Record<string, unknown>): Promise<void> {
    const parsed = parseMessageEvent(event);
    if (!parsed) return;
    await this.ingestParsed(userId, parsed);
  }

  /**
   * Importa o histórico recente que o WhatsApp envia logo após o pareamento (evento HistorySync).
   * Só entram mensagens dentro da retenção configurada pelo usuário (1h, 6h ou no máximo 24h),
   * com expiração = envio + retenção (uma mensagem de 20h atrás expira em 4h, não ganha 24h novas).
   * As mesmas regras de privacidade da ingestão ao vivo valem aqui (ingestParsed): conversas
   * bloqueadas ou não liberadas são registradas, mas suas mensagens não entram no cache.
   * O conteúdo das mensagens vai apenas para o cache efêmero em RAM, criptografado; no banco
   * ficam só os metadados de conversa (JID criptografado, nome, última atividade), como no ao vivo.
   */
  async ingestHistorySyncEvent(userId: string, event: Record<string, unknown>, nowMs = Date.now()): Promise<HistorySyncResult> {
    return this.withUserQueue(userId, () => this.ingestHistorySyncLocked(userId, event, nowMs));
  }

  private async ingestHistorySyncLocked(userId: string, event: Record<string, unknown>, nowMs: number): Promise<HistorySyncResult> {
    const result: HistorySyncResult = { parsed: 0, stored: 0, skippedOld: 0 };
    const user = await this.getUser(userId);
    if (!user) return result;
    const hours = normalizeRetentionHours(user.retention_hours);
    const oldestAllowedMs = nowMs - hours * HOUR_MS;
    const { messages, lidToPhone, syncType } = parseHistorySyncEvent(event, nowMs);
    // Só lotes ON_DEMAND (resposta a um pedido nosso) podem trazer mensagens além da retenção.
    const isOnDemandBatch = syncType != null && (/ON_DEMAND/i.test(syncType) || syncType === "6");
    result.parsed = messages.length;
    // Conversas 1:1 podem estar salvas pelo telefone ou pelo @lid. Um bloqueio em qualquer um
    // dos dois identificadores vale para a mesma pessoa.
    const phoneToLid = new Map<string, string>();
    for (const [lid, phone] of lidToPhone) phoneToLid.set(phone, lid);

    const altOf = (chatJid: string, list: typeof messages): string | null =>
      list[0]!.isGroup
        ? null
        : list.map((m) => m.altChatJid).find((jid) => Boolean(jid))
          ?? (isLidJid(chatJid) ? lidToPhone.get(chatJid) ?? null : phoneToLid.get(chatJid) ?? null);

    // Âncoras técnicas para todas as conversas do lote (inclusive bloqueadas e mensagens antigas):
    // só ID + direção + horário, nunca conteúdo.
    const allByChat = new Map<string, typeof messages>();
    for (const message of messages) {
      const list = allByChat.get(message.chatJid);
      if (list) list.push(message);
      else allByChat.set(message.chatJid, [message]);
    }
    for (const [chatJid, list] of allByChat) {
      const newest = list.reduce((a, b) => (b.sentAt.getTime() > a.sentAt.getTime() ? b : a));
      const anchor = { waId: newest.waId, fromMe: newest.fromMe, sentAtMs: newest.sentAt.getTime() };
      await this.rememberAnchor(userId, user, chatJid, anchor);
      const alt = altOf(chatJid, list);
      if (alt) await this.rememberAnchor(userId, user, alt, anchor);
    }

    const requests = this.activeOnDemandRequests(userId, nowMs);
    const touched = new Set<OnDemandRequest>();

    // Agrupa por conversa para registrar cada conversa uma única vez (evita consultas repetidas).
    const byChat = new Map<string, Array<{ message: (typeof messages)[number]; older: boolean }>>();
    for (const message of messages) {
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
            await this.ingestParsed(userId, message);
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

  private perChatCap(userId: string, chatHash?: string): number {
    const base = this.config.messageCachePerChatCap;
    const chats = this.onDemandChats.get(userId);
    if (!chats) return base;
    const now = Date.now();
    for (const [hash, until] of chats) if (until <= now) chats.delete(hash);
    if (chats.size === 0) {
      this.onDemandChats.delete(userId);
      return base;
    }
    if (chatHash !== undefined && !chats.has(chatHash)) return base;
    return base + ON_DEMAND_EXTRA_CAP;
  }

  /** Esquece pedidos sob demanda e marcas de conversas sincronizadas (usado ao desconectar e apagar tudo). */
  clearOnDemandState(userId: string): void {
    this.onDemandRequests.delete(userId);
    this.onDemandChats.delete(userId);
  }

  private anchorTtlMs(user: UserRow): number {
    return Math.min(normalizeRetentionHours(user.retention_hours), 24) * HOUR_MS;
  }

  /** Guarda só { waId, fromMe, sentAtMs } em RAM, com validade = retenção do usuário (máx. 24h) a partir de agora. */
  private async rememberAnchor(userId: string, user: UserRow, chatJid: string, anchor: TechnicalAnchor): Promise<void> {
    if (!anchor.waId || !Number.isFinite(anchor.sentAtMs)) return;
    try {
      await this.messages.putAnchor(userId, this.jidHash(chatJid), anchor, Date.now() + this.anchorTtlMs(user));
    } catch {
      // Âncora é auxiliar: uma falha nunca interrompe a ingestão.
    }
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
   * Mensagem além da retenção trazida por sync_chat_history: só para conversa liberada,
   * criptografada, em RAM, expirando 1h após a importação.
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
    const expiresAtMs = nowMs + ON_DEMAND_OLDER_TTL_MS;
    const chatHashForCap = this.jidHash(message.chatJid);
    const marked = this.onDemandChats.get(userId) ?? new Map<string, number>();
    marked.set(chatHashForCap, Math.max(marked.get(chatHashForCap) ?? 0, expiresAtMs));
    this.onDemandChats.set(userId, marked);
    const payload: CachedMessage = {
      chatJid: message.chatJid,
      waId: message.waId,
      senderJid: message.senderJid,
      senderName: message.senderName,
      fromMe: message.fromMe,
      kind: message.kind,
      text: message.text,
      media: message.media,
      sentAt: message.sentAt.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    return this.messages.put(
      {
        userId,
        chatHash: this.jidHash(message.chatJid),
        waId: message.waId,
        payload: encryptText(this.key, JSON.stringify(payload)),
        sentAtMs: message.sentAt.getTime(),
        expiresAtMs,
      },
      // Margem extra: as mensagens antigas são as mais velhas da conversa e não podem ser
      // descartadas pelo limite por conversa logo ao entrar.
      this.config.messageCachePerChatCap + ON_DEMAND_EXTRA_CAP,
    );
  }

  /**
   * Âncora para pedir histórico: a mensagem mais antiga viva no cache da conversa
   * (para paginar para trás) ou, se o cache estiver vazio (ex.: conversa recém-liberada),
   * a âncora técnica guardada em RAM.
   */
  async findSyncAnchor(userId: string, chatJid: string): Promise<SyncAnchor | null> {
    const entries = await this.messages.listChat(userId, this.jidHash(chatJid), this.perChatCap(userId, this.jidHash(chatJid)));
    const oldest = entries[entries.length - 1];
    if (oldest) {
      const decoded = this.decode(oldest);
      if (decoded) return { waId: decoded.waId, fromMe: decoded.fromMe, sentAtMs: oldest.sentAtMs, source: "cache" };
    }
    const anchor = await this.messages.getAnchor(userId, this.jidHash(chatJid));
    return anchor ? { ...anchor, source: "anchor" } : null;
  }

  /**
   * Âncora para o botão "Sincronizar histórico agora": a mensagem mais recente conhecida
   * (âncora técnica ou a mais nova do cache), para trazer as mensagens recentes anteriores a ela.
   */
  async findRecentSyncAnchor(userId: string, chatJid: string): Promise<SyncAnchor | null> {
    const chatHash = this.jidHash(chatJid);
    const technical = await this.messages.getAnchor(userId, chatHash);
    const newest = (await this.messages.listChat(userId, chatHash, 1))[0];
    const decoded = newest ? this.decode(newest) : null;
    if (decoded && newest && (!technical || newest.sentAtMs >= technical.sentAtMs)) {
      return { waId: decoded.waId, fromMe: decoded.fromMe, sentAtMs: newest.sentAtMs, source: "cache" };
    }
    return technical ? { ...technical, source: "anchor" } : null;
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
      this.registerOnDemandRequest(userId, target.jid, null, false);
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
   * Tool sync_chat_history: pede ao celular mensagens anteriores à âncora mais antiga da
   * conversa liberada e espera até ON_DEMAND_WAIT_MS pelo webhook HistorySync.
   * Mensagens além da retenção entram só em RAM por 1h.
   */
  async syncChatHistory(
    userId: string,
    chatJid: string,
    count: number,
    waitMs = ON_DEMAND_WAIT_MS,
  ): Promise<ChatHistorySyncResult> {
    const user = await this.getUser(userId);
    const chat = user ? await this.getChat(userId, chatJid) : null;
    if (!user || !chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      return { status: "blocked" };
    }
    const token = await this.connectedToken(userId);
    if (!token) return { status: "disconnected" };
    const anchor = await this.findSyncAnchor(userId, chat.jid);
    if (!anchor) return { status: "no_anchor" };
    const safeCount = Math.min(200, Math.max(1, Math.trunc(count) || 50));
    const request = this.registerOnDemandRequest(userId, chat.jid, null, true);
    try {
      await this.wuzapi.requestHistorySync(token, this.requestFor(chat.jid, anchor, safeCount));
    } catch {
      this.removeOnDemandRequest(userId, request);
      return { status: "request_failed" };
    }
    const arrived = await this.waitForOnDemand(request, waitMs);
    // Garante que a importação em segundo plano terminou antes de ler o cache.
    if (arrived) await this.withUserQueue(userId, async () => undefined);
    // Devolve tudo o que está vivo na conversa (inclusive o que foi trazido além da retenção).
    const messages = await this.listMessages(userId, chat.jid, this.config.messageCachePerChatCap + ON_DEMAND_EXTRA_CAP, false);
    const result: ChatHistorySyncResult = {
      status: arrived ? "synced" : "pending",
      imported: request.imported,
      importedOlder: request.importedOlder,
      anchorSource: anchor.source,
      messages,
      retentionHours: normalizeRetentionHours(user.retention_hours),
    };
    // O pedido segue ativo até expirar (60s), para lotes ON_DEMAND que cheguem logo depois.
    return result;
  }

  async ingestPushNameEvent(userId: string, event: Record<string, unknown>): Promise<void> {
    const parsed = parsePushNameEvent(event);
    if (!parsed) return;
    for (const jid of parsed.jids) {
      const existing = await this.getChat(userId, jid);
      if (!existing || existing.is_group) continue;
      await this.upsertChat(userId, { jid, isGroup: false, name: parsed.name });
    }
  }

  async readableChats(userId: string): Promise<ChatRow[]> {
    const user = await this.getUser(userId);
    if (!user) return [];
    const chats = await this.listRecentChats(userId, 200);
    return chats.filter((chat) => canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission }));
  }

  /** Quantidade de mensagens vivas no cache efêmero de uma conversa (usado por list_chats). */
  async cachedCount(userId: string, jid: string): Promise<number> {
    const entries = await this.messages.listChat(userId, this.jidHash(jid), this.config.messageCachePerChatCap);
    return entries.length;
  }

  /** Última mensagem viva no cache efêmero (prévia só para as tools, nunca para o painel). */
  async cachedPreview(userId: string, jid: string): Promise<string | null> {
    const entries = await this.messages.listChat(userId, this.jidHash(jid), 1);
    const message = entries[0] ? this.decode(entries[0]) : null;
    return message?.text ?? null;
  }

  async listMessages(userId: string, chatJid: string, limit: number, transcribeAudio: boolean): Promise<Array<Record<string, unknown>>> {
    const user = await this.getUser(userId);
    const chat = await this.getChat(userId, chatJid);
    if (!user || !chat || !canRead(user.permission_mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission })) {
      throw new Error("Chat bloqueado ou inexistente.");
    }
    const entries = await this.messages.listChat(userId, this.jidHash(chatJid), limit);
    const account = await this.getAccount(userId);
    const out: Array<Record<string, unknown>> = [];
    for (const entry of entries.reverse()) {
      const message = this.decode(entry);
      if (!message) continue;
      let text = message.text;
      if (transcribeAudio && message.kind === "audio" && message.media && account) {
        text = await this.transcribeMessage(account, message.media);
      }
      out.push({
        id: message.waId,
        chat_id: chatJid,
        from: message.senderName || message.senderJid,
        from_me: message.fromMe,
        kind: message.kind,
        text,
        sent_at: message.sentAt,
      });
    }
    return out;
  }

  private async transcribeMessage(account: AccountRow, media: MediaDescriptor): Promise<string> {
    let audio: Buffer | null = null;
    try {
      audio = await this.wuzapi.downloadAudio(this.accountToken(account), media);
      const transcript = await transcribeAndDiscard(audio, media.mimetype || "audio/ogg", this.transcriber);
      audio = null;
      return transcript ? `[áudio] ${transcript}` : "[áudio sem transcrição]";
    } catch {
      if (audio) audio.fill(0);
      return "[áudio indisponível]";
    }
  }

  async searchMessages(userId: string, query: string, limit: number): Promise<Array<Record<string, unknown>>> {
    const chats = await this.readableChats(userId);
    const allowed = new Map(chats.map((chat) => [this.jidHash(chat.jid), chat.jid]));
    // Varre todo o cache vivo da conta: após o HistorySync, 24h de várias conversas passam de 500 mensagens.
    const entries = await this.messages.listUser(userId, 100_000);
    const needle = query.trim().toLowerCase();
    const hits: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      const chatJid = allowed.get(entry.chatHash);
      if (!chatJid) continue;
      const message = this.decode(entry);
      if (!message || !message.text.toLowerCase().includes(needle)) continue;
      hits.push({
        chat_id: chatJid,
        id: message.waId,
        from: message.senderName,
        text: message.text,
        sent_at: message.sentAt,
      });
      if (hits.length >= limit) break;
    }
    return hits;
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
           COUNT(*) FILTER (WHERE created_at >= $2 AND tool_name IN ('list_chats', 'get_messages', 'search_messages', 'sync_chat_history')) AS queries,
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

  async purgeExpired(): Promise<number> {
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
    let contacts: Array<{ jid: string; name: string }>;
    try {
      contacts = await this.wuzapi.listContacts(token);
    } catch {
      // Falha de rede/API não conta como sincronização: o próximo poll tenta de novo.
      return;
    }

    const chats = await this.listIndividualChats(userId);
    const ownPhone = this.accountPhone(account);
    const ownerPhoneJid = ownPhone ? normalizeChatJid(`${ownPhone}@s.whatsapp.net`) : null;
    const byJid = new Map<string, string>();

    if (contacts.length > 0) {
      for (const contact of contacts) {
        const normalized = normalizeChatJid(contact.jid);
        const name = sanitizeChatName(contact.name);
        if (normalized && name) {
          byJid.set(normalized, name);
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
      await this.db.query(
        `INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at)
         VALUES ${rows.join(", ")}
         ON CONFLICT (user_id, jid_hash) DO UPDATE SET name = EXCLUDED.name
         WHERE EXCLUDED.name IS NOT NULL AND EXCLUDED.name <> ''`,
        values,
      );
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
    const phoneJid = normalizeChatJid(`${phone}@s.whatsapp.net`);
    const phoneHash = this.jidHash(phoneJid);
    const lidHash = this.jidHash(lidChat.jid);
    await this.copyCachedMessages(userId, lidHash, phoneHash);
    const phoneChat = await this.getChat(userId, phoneJid);
    const lastMessageAt = latestTimestamp(phoneChat?.last_message_at, lidChat.last_message_at);
    const permission = phoneChat && phoneChat.permission !== "read"
      ? phoneChat.permission
      : lidChat.permission;
    await this.db.transaction(async (tx) => {
      if (phoneChat) {
        await tx.query(
          "UPDATE chats SET name = $3, permission = $4, last_message_at = $5 WHERE user_id = $1 AND jid_hash = $2",
          [userId, phoneHash, name, permission, lastMessageAt],
        );
      } else {
        await tx.query(
          `INSERT INTO chats (user_id, jid_hash, jid_enc, name, is_group, permission, last_message_at)
           VALUES ($1, $2, $3, $4, FALSE, $5, $6)
           ON CONFLICT (user_id, jid_hash) DO UPDATE SET name = EXCLUDED.name, permission = EXCLUDED.permission, last_message_at = EXCLUDED.last_message_at`,
          [userId, phoneHash, encryptText(this.key, phoneJid), name, permission, lastMessageAt],
        );
      }
      await tx.query(
        "UPDATE send_log SET jid_hash = $3 WHERE user_id = $1 AND jid_hash = $2",
        [userId, lidHash, phoneHash],
      );
      await tx.query(
        "DELETE FROM chats WHERE user_id = $1 AND jid_hash = $2",
        [userId, lidHash],
      );
    });
  }

  /** Copia mensagens vivas do cache de um JID para outro (self-chat @lid -> telefone). */
  private async copyCachedMessages(userId: string, fromHash: string, toHash: string): Promise<void> {
    if (fromHash === toHash) return;
    const entries = await this.messages.listChat(userId, fromHash, this.config.messageCachePerChatCap);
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
        this.config.messageCachePerChatCap,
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
