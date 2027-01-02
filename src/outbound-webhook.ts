import { createHmac, randomBytes } from "node:crypto";
import type { AppConfig } from "./config.js";
import { decryptText, encryptText, opaqueId, randomId } from "./crypto.js";
import {
  OutboundWebhookTimeoutError,
  OutboundWebhookUrlError,
  defaultOutboundWebhookTransport,
  resolveOutboundWebhookUrl,
  type OutboundWebhookDnsResolver,
  type OutboundWebhookTransport,
} from "./outbound-webhook-url.js";
import { sanitizeChatName, type LiveMessageForOutboundWebhook, type OutboundWebhookSink, type Store, type TagRecord } from "./store.js";
import {
  resolveTagColor,
  TAG_ERROR_WEBHOOK_FILTER_INVALID,
  TAG_WEBHOOK_FILTER_MAX,
} from "./tags.js";

export const OUTBOUND_WEBHOOK_EVENT_MESSAGE_RECEIVED = "message.received";
export const OUTBOUND_WEBHOOK_EVENT_TEST = "webhook.test";
export const OUTBOUND_WEBHOOK_USER_AGENT = "Zapiro-Outbound-Webhook/1";
export const OUTBOUND_WEBHOOK_TIMEOUT_MS = 5_000;
export const OUTBOUND_WEBHOOK_MAX_BATCH_WINDOW_MS = 60_000;
export const OUTBOUND_WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
export const OUTBOUND_WEBHOOK_MAX_DELIVERIES = 20;

export const OUTBOUND_WEBHOOK_MESSAGES = {
  noUrl: "Salve uma URL de webhook antes de enviar o teste.",
  disabled: "O webhook está desativado. Reative-o antes de enviar o teste.",
  noWebhookToDelete: "Não há webhook de saída para remover.",
  noWebhookToRotate: "Não há webhook de saída para rotacionar.",
  noWebhookToToggle: "Não há webhook de saída para ativar ou desativar.",
  noWebhookToReactivate: "Não há webhook de saída para reativar.",
  timeout: "Tempo esgotado ao chamar o receptor.",
  connect: "Não foi possível conectar ao receptor.",
  redirect: "O receptor respondeu com redirecionamento, que não é seguido por segurança.",
  http: (status: number) => `O receptor respondeu HTTP ${status}.`,
  blocked: "O endereço do webhook deixou de ser permitido.",
  rateLimited: "Limite de envios do webhook atingido; a entrega foi adiada.",
  tagsLoadError: "Não foi possível carregar as tags agora. Tente novamente em instantes.",
} as const;

export class OutboundWebhookPanelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundWebhookPanelError";
  }
}

export type OutboundWebhookChatScope = "allowed" | "reply";
export type OutboundWebhookChatKind = "all" | "contacts" | "groups";
export type OutboundWebhookEvent = "message.received" | "webhook.test";

export function normalizeOutboundWebhookChatKind(value: unknown): OutboundWebhookChatKind {
  return value === "contacts" || value === "groups" ? value : "all";
}

function chatKindMatches(value: unknown, isGroup: boolean): boolean {
  const kind = normalizeOutboundWebhookChatKind(value);
  if (kind === "contacts") return isGroup === false;
  if (kind === "groups") return isGroup === true;
  return true;
}

export interface OutboundWebhookPanelData {
  configured: boolean;
  url: string;
  enabled: boolean;
  chatScope: OutboundWebhookChatScope;
  chatKind: OutboundWebhookChatKind;
  mentionsOnly: boolean;
  maskedSecret: string | null;
  consecutiveFailures: number;
  disabledReason: string | null;
  disabledAt: string | null;
  lastDeliveryAt: string | null;
  lastDeliveryOk: boolean | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  /** Presente apenas na resposta de criação/rotação do segredo. */
  revealedSecret?: string | null;
  /** Erro de validação reexibido no painel. */
  error?: string | null;
  draftUrl?: string | null;
  draftChatScope?: OutboundWebhookChatScope;
  draftChatKind?: OutboundWebhookChatKind;
  draftMentionsOnly?: boolean;
  /** Filtro do webhook: ids de tags da conta. Opcional para não quebrar literais existentes. */
  tagIds?: string[];
  includeTagNames?: boolean;
  allowAssistantTagChanges?: boolean;
  tagOptions?: Array<{ id: string; name: string; colorKey: string; colorHex: string | null; bg: string; fg: string }>;
  /** Presente quando não foi possível carregar as tags para o filtro do painel. */
  tagOptionsError?: string | null;
  draftTagIds?: string[];
  draftIncludeTagNames?: boolean;
  draftAllowAssistantTagChanges?: boolean;
}

export interface OutboundWebhookOptions {
  resolver?: OutboundWebhookDnsResolver;
  transport?: OutboundWebhookTransport;
  now?: () => number;
  timeoutMs?: number;
  maxBatchWindowMs?: number;
  /** Janelas de limite por usuário; padrão 60 s e 1 h (sobrescrevível só em testes). */
  minuteWindowMs?: number;
  hourWindowMs?: number;
}

interface WebhookRow {
  user_id: string;
  url: string;
  secret_enc: string;
  enabled: boolean;
  chat_scope: OutboundWebhookChatScope;
  chat_kind: OutboundWebhookChatKind | null;
  mentions_only: boolean;
  consecutive_failures: number | string;
  disabled_reason: string | null;
  disabled_at: Date | string | null;
  last_delivery_at: Date | string | null;
  last_delivery_ok: boolean | null;
  last_http_status: number | null;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  include_tag_names?: boolean | null;
  allow_assistant_tag_changes?: boolean | null;
  tag_ids?: string[] | null;
}

interface DebounceState {
  key: string;
  userId: string;
  chatHash: string;
  chatJid: string;
  isGroup: boolean;
  count: number;
  firstArrivalMs: number;
  firstMessageMs: number;
  lastMessageMs: number;
  mentionsMe: boolean;
  timer: NodeJS.Timeout;
}

interface PendingDelay {
  userId: string;
  epoch: number;
  handle: NodeJS.Timeout;
  cancel: () => void;
}

interface DeliveryOutcome {
  ok: boolean;
  httpStatus: number | null;
  errorSummary: string | null;
  attempts: number;
}

export function generateOutboundWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function maskOutboundWebhookSecret(secret: string): string {
  return `whsec_…${secret.slice(-4)}`;
}

/** Assinatura no formato Stripe: `t=<segundos Unix>,v1=<HMAC-SHA256 hex de "${t}.${rawBody}">` usando o segredo whsec_ como chave. */
export function signOutboundWebhook(secret: string, timestamp: string | number, rawBody: string): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

export function buildMessageReceivedPayload(input: {
  deliveryId: string;
  accountRef: string;
  chatId: string;
  chatName: string | null;
  isGroup: boolean;
  messageCount: number;
  firstMessageAt: string;
  lastMessageAt: string;
  mentionsMe: boolean;
  tags?: string[];
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    event: OUTBOUND_WEBHOOK_EVENT_MESSAGE_RECEIVED,
    delivery_id: input.deliveryId,
    account_ref: input.accountRef,
    chat_id: input.chatId,
    chat_name: input.chatName,
    is_group: input.isGroup,
    message_count: input.messageCount,
    first_message_at: input.firstMessageAt,
    last_message_at: input.lastMessageAt,
    mentions_me: input.mentionsMe,
  };
  if (input.tags !== undefined) payload.tags = [...input.tags];
  return payload;
}

export function buildWebhookTestPayload(input: {
  deliveryId: string;
  accountRef: string;
  sentAt: string;
}): Record<string, unknown> {
  return {
    event: OUTBOUND_WEBHOOK_EVENT_TEST,
    delivery_id: input.deliveryId,
    account_ref: input.accountRef,
    sent_at: input.sentAt,
  };
}

function positiveNumber(value: number | undefined, fallback: number, min = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof OutboundWebhookTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

const WEBHOOK_LOAD_SQL = `SELECT * FROM outbound_webhooks w
LEFT JOIN LATERAL (
  SELECT COALESCE(array_agg(tag_id ORDER BY tag_id), '{}'::TEXT[]) AS tag_ids
  FROM outbound_webhook_tags
  WHERE user_id = w.user_id
) wt ON TRUE
WHERE w.user_id = $1`;

function webhookTagIds(row: { tag_ids?: unknown }): string[] {
  const raw = row.tag_ids;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function normalizeWebhookTagIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    const value = item.trim();
    if (!value) throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  if (out.length > TAG_WEBHOOK_FILTER_MAX) {
    throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
  }
  return out;
}

function sortedTagNames(tags: TagRecord[]): string[] {
  const key = (tag: TagRecord): string =>
    tag.name_normalized || tag.name.toLocaleLowerCase("pt-BR").normalize("NFC");
  return [...tags]
    .sort((a, b) => {
      const ak = key(a);
      const bk = key(b);
      return ak < bk ? -1 : ak > bk ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .map((tag) => tag.name);
}

function sameTagNames(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export class OutboundWebhookDispatcher implements OutboundWebhookSink {
  private readonly resolver?: OutboundWebhookDnsResolver;
  private readonly transport: OutboundWebhookTransport;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxBatchWindowMs: number;
  private readonly minuteWindowMs: number;
  private readonly hourWindowMs: number;
  private readonly debounceStates = new Map<string, DebounceState>();
  private readonly userChains = new Map<string, Promise<void>>();
  private readonly userEpochs = new Map<string, number>();
  private readonly pendingDelays = new Map<number, PendingDelay>();
  private readonly rateTimestamps = new Map<string, number[]>();
  private delaySeq = 0;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly options: OutboundWebhookOptions = {},
  ) {
    this.resolver = options.resolver;
    this.transport = options.transport ?? defaultOutboundWebhookTransport;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = positiveNumber(options.timeoutMs, OUTBOUND_WEBHOOK_TIMEOUT_MS);
    this.maxBatchWindowMs = positiveNumber(options.maxBatchWindowMs, OUTBOUND_WEBHOOK_MAX_BATCH_WINDOW_MS);
    this.minuteWindowMs = positiveNumber(options.minuteWindowMs, 60_000);
    this.hourWindowMs = positiveNumber(options.hourWindowMs, 3_600_000);
    this.store.setOutboundWebhookSink(this);
  }

  private get config(): AppConfig {
    return this.store.config;
  }

  private debounceMs(): number {
    return positiveNumber(this.config.outboundWebhookDebounceMs, 60_000);
  }

  private maxAttempts(): number {
    return positiveNumber(this.config.outboundWebhookMaxAttempts, 4);
  }

  private retryBaseMs(): number {
    return positiveNumber(this.config.outboundWebhookRetryBaseMs, 1_000, 0);
  }

  private disableAfter(): number {
    return positiveNumber(this.config.outboundWebhookDisableAfter, 10);
  }

  private ratePerMinute(): number {
    return positiveNumber(this.config.outboundWebhookRatePerMinute, 30);
  }

  private ratePerHour(): number {
    return positiveNumber(this.config.outboundWebhookRatePerHour, 300);
  }

  private currentEpoch(userId: string): number {
    return this.userEpochs.get(userId) ?? 0;
  }

  private isCancelled(userId: string, epoch: number): boolean {
    return this.stopped || this.currentEpoch(userId) !== epoch;
  }

  private sleepCancellable(userId: string, ms: number, epoch: number): Promise<boolean> {
    if (this.isCancelled(userId, epoch)) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const id = ++this.delaySeq;
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(handle);
        this.pendingDelays.delete(id);
        resolve(value);
      };
      const handle = setTimeout(() => {
        finish(!this.isCancelled(userId, epoch));
      }, ms);
      this.pendingDelays.set(id, {
        userId,
        epoch,
        handle,
        cancel: () => finish(false),
      });
    });
  }

  private cancelDelay(delay: PendingDelay): void {
    delay.cancel();
  }

  /** Cancela debounce, esperas de retentativa/limite e remove o gancho da conta (wipe/remoção). */
  cancelUser(userId: string): void {
    this.userEpochs.set(userId, this.currentEpoch(userId) + 1);
    this.rateTimestamps.delete(userId);
    for (const [key, state] of [...this.debounceStates]) {
      if (state.userId !== userId) continue;
      clearTimeout(state.timer);
      this.debounceStates.delete(key);
    }
    for (const delay of [...this.pendingDelays.values()]) {
      if (delay.userId === userId) this.cancelDelay(delay);
    }
  }

  /** Encerramento do processo: cancela todos os timers e não inicia envio novo. */
  stop(): void {
    this.stopped = true;
    for (const state of this.debounceStates.values()) clearTimeout(state.timer);
    this.debounceStates.clear();
    for (const delay of [...this.pendingDelays.values()]) this.cancelDelay(delay);
  }

  private async loadWebhook(userId: string): Promise<WebhookRow | null> {
    const result = await this.store.db.query<WebhookRow>(WEBHOOK_LOAD_SQL, [userId]);
    return result.rows[0] ?? null;
  }

  private async flushAliasesForDelivery(userId: string): Promise<boolean> {
    if (typeof this.store.flushPendingTagAliases !== "function") return true;
    try {
      await this.store.flushPendingTagAliases(userId);
      return true;
    } catch {
      return false;
    }
  }

  private async loadConversationTags(userId: string, chatJid: string): Promise<TagRecord[] | null> {
    if (typeof this.store.getChatTags !== "function") return null;
    try {
      return await this.store.getChatTags(userId, chatJid);
    } catch {
      return null;
    }
  }

  async handleLiveMessage(userId: string, message: LiveMessageForOutboundWebhook): Promise<void> {
    if (this.stopped) return;
    try {
      const row = await this.loadWebhook(userId);
      if (!row || !row.enabled) return;
      this.scheduleDebounce(userId, message);
    } catch {
      // Falha do webhook nunca derruba a ingestão.
    }
  }

  private scheduleDebounce(userId: string, message: LiveMessageForOutboundWebhook): void {
    const chatHash = this.store.jidHash(message.chatJid);
    const key = `${userId}:${chatHash}`;
    const nowMs = this.now();
    const sentMs = message.sentAt instanceof Date && !Number.isNaN(message.sentAt.getTime())
      ? message.sentAt.getTime()
      : nowMs;
    const existing = this.debounceStates.get(key);
    if (existing) {
      // Janela fixa: o prazo continua ancorado na primeira mensagem do lote.
      existing.count += 1;
      existing.firstMessageMs = Math.min(existing.firstMessageMs, sentMs);
      existing.lastMessageMs = Math.max(existing.lastMessageMs, sentMs);
      existing.mentionsMe = existing.mentionsMe || message.mentionsMe;
      existing.isGroup = message.isGroup;
      return;
    }
    const state: DebounceState = {
      key,
      userId,
      chatHash,
      chatJid: message.chatJid,
      isGroup: message.isGroup,
      count: 1,
      firstArrivalMs: nowMs,
      firstMessageMs: sentMs,
      lastMessageMs: sentMs,
      mentionsMe: message.mentionsMe,
      timer: setTimeout(() => this.flushKey(key), Math.max(0, Math.min(this.debounceMs(), this.maxBatchWindowMs))),
    };
    this.debounceStates.set(key, state);
  }

  private flushKey(key: string): void {
    const state = this.debounceStates.get(key);
    if (!state) return;
    this.debounceStates.delete(key);
    clearTimeout(state.timer);
    if (this.stopped) return;
    void this.enqueue(state.userId, async () => {
      await this.deliverMessageReceived(state);
    });
  }

  private enqueue(userId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.userChains.get(userId) ?? Promise.resolve();
    const run = previous
      .then(task, task)
      .catch(() => undefined);
    const tail = run.then(() => {
      if (this.userChains.get(userId) === tail) this.userChains.delete(userId);
    });
    this.userChains.set(userId, tail);
    return run;
  }

  /** Espera as cadeias de entrega em andamento (útil em testes e encerramento cooperativo). */
  async waitForIdle(userId?: string): Promise<void> {
    for (let guard = 0; guard < 1_000; guard += 1) {
      const pending = userId
        ? [this.userChains.get(userId)].filter((item): item is Promise<void> => Boolean(item))
        : [...this.userChains.values()];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  private checkAndConsumeRate(userId: string): { allowed: boolean; retryAfterMs: number } {
    const nowMs = this.now();
    const hourWindow = this.hourWindowMs;
    const minuteWindow = this.minuteWindowMs;
    const current = (this.rateTimestamps.get(userId) ?? []).filter((timestamp) => nowMs - timestamp < hourWindow);
    const lastMinute = current.filter((timestamp) => nowMs - timestamp < minuteWindow);
    let retryAfterMs = 0;
    if (lastMinute.length >= this.ratePerMinute()) {
      const oldest = lastMinute[0] ?? nowMs;
      retryAfterMs = Math.max(retryAfterMs, oldest + minuteWindow - nowMs);
    }
    if (current.length >= this.ratePerHour()) {
      const oldest = current[0] ?? nowMs;
      retryAfterMs = Math.max(retryAfterMs, oldest + hourWindow - nowMs);
    }
    if (retryAfterMs > 0) {
      this.rateTimestamps.set(userId, current);
      return { allowed: false, retryAfterMs: Math.max(1, retryAfterMs) };
    }
    current.push(nowMs);
    this.rateTimestamps.set(userId, current);
    return { allowed: true, retryAfterMs: 0 };
  }

  private async deliverMessageReceived(state: DebounceState): Promise<void> {
    const userId = state.userId;
    const epoch = this.currentEpoch(userId);
    if (this.isCancelled(userId, epoch)) return;
    const row = await this.loadWebhook(userId);
    if (!row || !row.enabled) return;
    if (!(await this.store.getUser(userId))) return;
    const filterTagIds = webhookTagIds(row);
    const includeTagNames = row.include_tag_names === true;
    const needsTags = filterTagIds.length > 0 || includeTagNames;
    const flushed = await this.flushAliasesForDelivery(userId);
    if (!flushed && needsTags) return;
    let tags: TagRecord[] | null = null;
    if (needsTags) {
      tags = await this.loadConversationTags(userId, state.chatJid);
      if (!tags) return;
    }
    const chat = await this.store.getReadableChatForOutbound(userId, state.chatJid);
    if (!chat) return;
    if (row.chat_scope === "reply" && chat.permission !== "reply") return;
    if (row.mentions_only && !state.mentionsMe) return;
    if (!chatKindMatches(row.chat_kind, chat.is_group)) return;
    if (filterTagIds.length > 0) {
      const currentTags = tags ?? [];
      if (!currentTags.some((tag) => filterTagIds.includes(tag.id))) return;
    }
    const deliveryId = randomId();
    const tagNames = includeTagNames ? sortedTagNames(tags ?? []) : undefined;
    const payload = buildMessageReceivedPayload({
      deliveryId,
      accountRef: opaqueId(this.config.messageEncryptionKey, "outbound-account", userId),
      chatId: chat.jid,
      chatName: sanitizeChatName(chat.name),
      isGroup: chat.is_group,
      messageCount: state.count,
      firstMessageAt: new Date(state.firstMessageMs).toISOString(),
      lastMessageAt: new Date(state.lastMessageMs).toISOString(),
      mentionsMe: state.mentionsMe,
      ...(includeTagNames ? { tags: tagNames ?? [] } : {}),
    });
    await this.deliver({
      userId,
      deliveryId,
      event: OUTBOUND_WEBHOOK_EVENT_MESSAGE_RECEIVED,
      body: JSON.stringify(payload),
      epoch,
      countFailure: true,
      singleAttempt: false,
      chatJid: state.chatJid,
      mentionsMe: state.mentionsMe,
      ...(includeTagNames ? { tagsPayload: { names: tagNames ?? [] } } : {}),
    });
  }

  async sendTest(userId: string): Promise<{ ok: boolean; preconditionError?: string; errorSummary?: string }> {
    const row = await this.loadWebhook(userId);
    if (!row || !row.url.trim()) return { ok: false, preconditionError: OUTBOUND_WEBHOOK_MESSAGES.noUrl };
    if (!row.enabled) return { ok: false, preconditionError: OUTBOUND_WEBHOOK_MESSAGES.disabled };
    if (this.stopped) return { ok: false, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.connect };
    const epoch = this.currentEpoch(userId);
    const deliveryId = randomId();
    const payload = buildWebhookTestPayload({
      deliveryId,
      accountRef: opaqueId(this.config.messageEncryptionKey, "outbound-account", userId),
      sentAt: new Date(this.now()).toISOString(),
    });
    const outcome = await this.deliver({
      userId,
      deliveryId,
      event: OUTBOUND_WEBHOOK_EVENT_TEST,
      body: JSON.stringify(payload),
      epoch,
      countFailure: false,
      singleAttempt: true,
    });
    return outcome.ok ? { ok: true } : { ok: false, errorSummary: outcome.errorSummary ?? OUTBOUND_WEBHOOK_MESSAGES.connect };
  }

  private async messageStillMatches(input: {
    userId: string;
    row: WebhookRow;
    chatJid: string;
    mentionsMe: boolean;
    tags?: TagRecord[] | null;
  }): Promise<boolean> {
    const chat = await this.store.getReadableChatForOutbound(input.userId, input.chatJid);
    if (!chat) return false;
    if (input.row.chat_scope === "reply" && chat.permission !== "reply") return false;
    if (input.row.mentions_only && !input.mentionsMe) return false;
    if (!chatKindMatches(input.row.chat_kind, chat.is_group)) return false;
    const filterTagIds = webhookTagIds(input.row);
    if (filterTagIds.length > 0) {
      const tags = input.tags ?? [];
      if (!tags.some((tag) => filterTagIds.includes(tag.id))) return false;
    }
    return true;
  }

  private async abortDelivery(input: {
    userId: string;
    deliveryId: string;
    event: OutboundWebhookEvent;
    epoch: number;
    attempts: number;
    lastHttpStatus: number | null;
    lastErrorSummary: string | null;
    countFailure: boolean;
  }): Promise<DeliveryOutcome> {
    // Sem nenhuma tentativa HTTP, o lote fora do filtro novo é descartado em silêncio.
    if (input.attempts > 0 && !this.isCancelled(input.userId, input.epoch)) {
      const current = await this.loadWebhook(input.userId);
      if (current && current.enabled) {
        await this.recordOutcome({
          userId: input.userId,
          deliveryId: input.deliveryId,
          event: input.event,
          ok: false,
          httpStatus: input.lastHttpStatus,
          errorSummary: input.lastErrorSummary,
          attemptCount: input.attempts,
          countFailure: input.countFailure,
        });
      }
    }
    return {
      ok: false,
      httpStatus: input.lastHttpStatus,
      errorSummary: input.lastErrorSummary,
      attempts: input.attempts,
    };
  }

  private async deliver(input: {
    userId: string;
    deliveryId: string;
    event: OutboundWebhookEvent;
    body: string;
    epoch: number;
    countFailure: boolean;
    singleAttempt: boolean;
    chatJid?: string;
    mentionsMe?: boolean;
    /** Presente quando o corpo enviado tem a chave tags (include_tag_names ativo no flush). */
    tagsPayload?: { names: string[] };
  }): Promise<DeliveryOutcome> {
    const { userId, deliveryId, event, body, epoch, countFailure, singleAttempt } = input;
    const maxAttempts = singleAttempt ? 1 : this.maxAttempts();
    let attempts = 0;
    let lastHttpStatus: number | null = null;
    let lastErrorSummary: string | null = OUTBOUND_WEBHOOK_MESSAGES.connect;
    const abort = () => this.abortDelivery({
      userId,
      deliveryId,
      event,
      epoch,
      attempts,
      lastHttpStatus,
      lastErrorSummary,
      countFailure,
    });
    const messageOutOfFilter = async (row: WebhookRow): Promise<boolean> => {
      if (event !== OUTBOUND_WEBHOOK_EVENT_MESSAGE_RECEIVED || input.chatJid === undefined) return false;
      const filterTagIds = webhookTagIds(row);
      const includeTagNames = row.include_tag_names === true;
      const needsTags = filterTagIds.length > 0 || includeTagNames || input.tagsPayload !== undefined;
      const flushed = await this.flushAliasesForDelivery(userId);
      if (!flushed && needsTags) return true;
      let tags: TagRecord[] | null = null;
      if (needsTags) {
        tags = await this.loadConversationTags(userId, input.chatJid);
        if (!tags) return true;
      }
      if (input.tagsPayload !== undefined) {
        if (!includeTagNames) return true;
        const currentNames = sortedTagNames(tags ?? []);
        if (!sameTagNames(currentNames, input.tagsPayload.names)) return true;
      }
      return !(await this.messageStillMatches({
        userId,
        row,
        chatJid: input.chatJid,
        mentionsMe: Boolean(input.mentionsMe),
        tags,
      }));
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.isCancelled(userId, epoch)) {
        return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
      }
      let row = await this.loadWebhook(userId);
      if (!row || !row.enabled) {
        return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
      }
      if (!(await this.store.getUser(userId))) {
        return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
      }
      if (await messageOutOfFilter(row)) {
        return abort();
      }

      // Limite por usuário: adia sem contar falha consecutiva nem consumir tentativa.
      let rate = this.checkAndConsumeRate(userId);
      while (!rate.allowed) {
        await this.recordRateLimited(userId, deliveryId, event, attempts);
        const waited = await this.sleepCancellable(userId, rate.retryAfterMs, epoch);
        if (!waited) {
          return { ok: false, httpStatus: lastHttpStatus, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.rateLimited, attempts };
        }
        if (this.isCancelled(userId, epoch)) {
          return { ok: false, httpStatus: lastHttpStatus, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.rateLimited, attempts };
        }
        row = await this.loadWebhook(userId);
        if (!row || !row.enabled) {
          return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
        }
        if (!(await this.store.getUser(userId))) {
          return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
        }
        if (await messageOutOfFilter(row)) {
          return abort();
        }
        rate = this.checkAndConsumeRate(userId);
      }
      attempts += 1;

      let outcome: { ok: boolean; httpStatus: number | null; errorSummary: string | null };
      let resolved: Awaited<ReturnType<typeof resolveOutboundWebhookUrl>> | null = null;
      let validationError: string | null = null;
      try {
        resolved = await resolveOutboundWebhookUrl(row.url, { resolver: this.resolver });
      } catch (error) {
        validationError = error instanceof OutboundWebhookUrlError && error.code === "blocked"
          ? OUTBOUND_WEBHOOK_MESSAGES.blocked
          : OUTBOUND_WEBHOOK_MESSAGES.connect;
      }

      if (!resolved || validationError) {
        outcome = { ok: false, httpStatus: null, errorSummary: validationError ?? OUTBOUND_WEBHOOK_MESSAGES.connect };
      } else {
        const timestamp = Math.floor(this.now() / 1000).toString();
        let secret: string;
        try {
          secret = decryptText(this.config.messageEncryptionKey, row.secret_enc);
        } catch {
          secret = "";
        }
        if (!secret) {
          outcome = { ok: false, httpStatus: null, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.connect };
        } else {
          const headers: Record<string, string> = {
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": OUTBOUND_WEBHOOK_USER_AGENT,
            "X-Zapiro-Event": event,
            "X-Zapiro-Delivery": deliveryId,
            "X-Zapiro-Timestamp": timestamp,
            "X-Zapiro-Signature": signOutboundWebhook(secret, timestamp, body),
          };
          try {
            const response = await this.transport({
              url: resolved.url,
              addresses: resolved.addresses,
              headers,
              body,
              timeoutMs: this.timeoutMs,
            });
            const status = response?.status ?? 0;
            if (status >= 300 && status < 400) {
              outcome = { ok: false, httpStatus: status, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.redirect };
            } else if (status >= 200 && status < 300) {
              outcome = { ok: true, httpStatus: status, errorSummary: null };
            } else {
              outcome = { ok: false, httpStatus: status, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.http(status) };
            }
          } catch (error) {
            outcome = isTimeoutError(error)
              ? { ok: false, httpStatus: null, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.timeout }
              : { ok: false, httpStatus: null, errorSummary: OUTBOUND_WEBHOOK_MESSAGES.connect };
          }
        }
      }

      if (this.isCancelled(userId, epoch)) {
        return { ok: false, httpStatus: outcome.httpStatus, errorSummary: outcome.errorSummary, attempts };
      }

      if (outcome.ok) {
        const current = await this.loadWebhook(userId);
        if (current) {
          await this.recordOutcome({
            userId,
            deliveryId,
            event,
            ok: true,
            httpStatus: outcome.httpStatus,
            errorSummary: null,
            attemptCount: attempts,
            countFailure,
          });
        }
        return { ...outcome, attempts };
      }

      lastHttpStatus = outcome.httpStatus;
      lastErrorSummary = outcome.errorSummary;
      if (attempt < maxAttempts) {
        const base = this.retryBaseMs();
        const delay = base * 2 ** (attempt - 1);
        const waited = await this.sleepCancellable(userId, delay, epoch);
        if (!waited) {
          return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
        }
        continue;
      }
    }
    if (!this.isCancelled(userId, epoch)) {
      const current = await this.loadWebhook(userId);
      if (current) {
        await this.recordOutcome({
          userId,
          deliveryId,
          event,
          ok: false,
          httpStatus: lastHttpStatus,
          errorSummary: lastErrorSummary,
          attemptCount: attempts,
          countFailure,
        });
      }
    }
    return { ok: false, httpStatus: lastHttpStatus, errorSummary: lastErrorSummary, attempts };
  }

  private async recordRateLimited(
    userId: string,
    deliveryId: string,
    event: OutboundWebhookEvent,
    attemptCount: number,
  ): Promise<void> {
    const row = await this.loadWebhook(userId);
    if (!row) return;
    await this.store.db.query(
      `UPDATE outbound_webhooks
       SET last_delivery_at = NOW(), last_delivery_ok = FALSE, last_http_status = NULL,
           last_error = $2, updated_at = NOW()
       WHERE user_id = $1`,
      [userId, OUTBOUND_WEBHOOK_MESSAGES.rateLimited],
    );
    await this.store.db.query(
      `INSERT INTO outbound_webhook_deliveries
        (id, user_id, event, ok, http_status, error_summary, attempt_count)
       VALUES ($1,$2,$3,FALSE,NULL,$4,$5)
       ON CONFLICT (id) DO UPDATE
       SET ok = EXCLUDED.ok, http_status = EXCLUDED.http_status,
           error_summary = EXCLUDED.error_summary, attempt_count = EXCLUDED.attempt_count`,
      [deliveryId, userId, event, OUTBOUND_WEBHOOK_MESSAGES.rateLimited, attemptCount],
    );
    await this.pruneDeliveries(userId);
  }

  private async recordOutcome(input: {
    userId: string;
    deliveryId: string;
    event: OutboundWebhookEvent;
    ok: boolean;
    httpStatus: number | null;
    errorSummary: string | null;
    attemptCount: number;
    countFailure: boolean;
  }): Promise<void> {
    const { userId, deliveryId, event, ok, httpStatus, errorSummary, attemptCount, countFailure } = input;
    if (ok) {
      await this.store.db.query(
        `UPDATE outbound_webhooks
         SET consecutive_failures = 0, last_delivery_at = NOW(), last_delivery_ok = TRUE,
             last_http_status = $2, last_error = NULL, updated_at = NOW()
         WHERE user_id = $1`,
        [userId, httpStatus],
      );
    } else if (countFailure && event === OUTBOUND_WEBHOOK_EVENT_MESSAGE_RECEIVED) {
      await this.store.db.query(
        `UPDATE outbound_webhooks
         SET consecutive_failures = consecutive_failures + 1,
             last_delivery_at = NOW(), last_delivery_ok = FALSE,
             last_http_status = $2, last_error = $3,
             disabled_reason = CASE WHEN consecutive_failures + 1 >= $4 THEN 'consecutive_failures' ELSE disabled_reason END,
             disabled_at = CASE WHEN consecutive_failures + 1 >= $4 THEN NOW() ELSE disabled_at END,
             enabled = CASE WHEN consecutive_failures + 1 >= $4 THEN FALSE ELSE enabled END,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, httpStatus, errorSummary, this.disableAfter()],
      );
    } else {
      await this.store.db.query(
        `UPDATE outbound_webhooks
         SET last_delivery_at = NOW(), last_delivery_ok = FALSE,
             last_http_status = $2, last_error = $3, updated_at = NOW()
         WHERE user_id = $1`,
        [userId, httpStatus, errorSummary],
      );
    }
    await this.store.db.query(
      `INSERT INTO outbound_webhook_deliveries
        (id, user_id, event, ok, http_status, error_summary, attempt_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE
       SET ok = EXCLUDED.ok, http_status = EXCLUDED.http_status,
           error_summary = EXCLUDED.error_summary, attempt_count = EXCLUDED.attempt_count`,
      [deliveryId, userId, event, ok, httpStatus, errorSummary, attemptCount],
    );
    await this.pruneDeliveries(userId);
  }

  private async pruneDeliveries(userId: string): Promise<void> {
    await this.store.db.query(
      `DELETE FROM outbound_webhook_deliveries
       WHERE user_id = $1 AND id NOT IN (
         SELECT id FROM outbound_webhook_deliveries
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2
       )`,
      [userId, OUTBOUND_WEBHOOK_MAX_DELIVERIES],
    );
  }

  // -------------------------------------------------------------------------
  // Painel autenticado
  // -------------------------------------------------------------------------

  async getPanelData(userId: string): Promise<OutboundWebhookPanelData> {
    const row = await this.loadWebhook(userId);
    let tagOptions: OutboundWebhookPanelData["tagOptions"] = [];
    let tagOptionsError: string | null = null;
    if (typeof this.store.listTags === "function") {
      try {
        const tags = await this.store.listTags(userId);
        tagOptions = tags.map((tag) => {
          const color = resolveTagColor(tag.color_key, tag.color_hex);
          return {
            id: tag.id,
            name: tag.name,
            colorKey: tag.color_key,
            colorHex: tag.color_hex ?? null,
            bg: color.bg,
            fg: color.fg,
          };
        });
      } catch {
        tagOptions = [];
        tagOptionsError = OUTBOUND_WEBHOOK_MESSAGES.tagsLoadError;
      }
    } else {
      tagOptionsError = OUTBOUND_WEBHOOK_MESSAGES.tagsLoadError;
    }
    if (!row) {
      return {
        configured: false,
        url: "",
        enabled: false,
        chatScope: "allowed",
        chatKind: "all",
        mentionsOnly: false,
        maskedSecret: null,
        consecutiveFailures: 0,
        disabledReason: null,
        disabledAt: null,
        lastDeliveryAt: null,
        lastDeliveryOk: null,
        lastHttpStatus: null,
        lastError: null,
        tagIds: [],
        includeTagNames: false,
        allowAssistantTagChanges: false,
        tagOptions,
        tagOptionsError,
      };
    }
    let maskedSecret: string | null = null;
    try {
      maskedSecret = maskOutboundWebhookSecret(decryptText(this.config.messageEncryptionKey, row.secret_enc));
    } catch {
      // Segredo ilegível com a chave atual: não mostra máscara.
    }
    return {
      configured: true,
      url: row.url,
      enabled: Boolean(row.enabled),
      chatScope: row.chat_scope === "reply" ? "reply" : "allowed",
      chatKind: normalizeOutboundWebhookChatKind(row.chat_kind),
      mentionsOnly: Boolean(row.mentions_only),
      maskedSecret,
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      disabledReason: row.disabled_reason ?? null,
      disabledAt: isoOrNull(row.disabled_at),
      lastDeliveryAt: isoOrNull(row.last_delivery_at),
      lastDeliveryOk: row.last_delivery_ok === null || row.last_delivery_ok === undefined ? null : Boolean(row.last_delivery_ok),
      lastHttpStatus: row.last_http_status === null || row.last_http_status === undefined ? null : Number(row.last_http_status),
      lastError: row.last_error ?? null,
      tagIds: webhookTagIds(row),
      includeTagNames: row.include_tag_names === true,
      allowAssistantTagChanges: row.allow_assistant_tag_changes === true,
      tagOptions,
      tagOptionsError,
    };
  }

  async saveWebhook(
    userId: string,
    input: {
      url: string;
      chatScope: OutboundWebhookChatScope;
      mentionsOnly: boolean;
      /** Ausente em formulário antigo: preserva o valor salvo ou usa 'all' na criação. */
      chatKind?: OutboundWebhookChatKind;
      /** Ausente em formulário antigo: preserva o filtro salvo (ou vazio na criação). */
      tagIds?: string[];
      includeTagNames?: boolean;
      allowAssistantTagChanges?: boolean;
    },
  ): Promise<{ created: boolean; secret: string | null }> {
    const trimmed = String(input.url ?? "").trim();
    await resolveOutboundWebhookUrl(trimmed, { resolver: this.resolver });
    const chatScope: OutboundWebhookChatScope = input.chatScope === "reply" ? "reply" : "allowed";
    const mentionsOnly = Boolean(input.mentionsOnly);
    if (input.includeTagNames !== undefined && typeof input.includeTagNames !== "boolean") {
      throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    }
    if (input.allowAssistantTagChanges !== undefined && typeof input.allowAssistantTagChanges !== "boolean") {
      throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    }
    return this.store.db.transaction(async (tx) => {
      await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
      const existingResult = await tx.query<WebhookRow>(WEBHOOK_LOAD_SQL, [userId]);
      const existing = existingResult.rows[0] ?? null;
      let requestedTagIds: string[] | undefined;
      if (input.tagIds !== undefined) {
        requestedTagIds = normalizeWebhookTagIds(input.tagIds);
        if (requestedTagIds.length > 0) {
          const placeholders = requestedTagIds.map((_, index) => `$${index + 2}`).join(", ");
          const found = await tx.query<{ id: string }>(
            `SELECT id FROM tags WHERE user_id = $1 AND id IN (${placeholders})`,
            [userId, ...requestedTagIds],
          );
          const foundIds = new Set(found.rows.map((row) => row.id));
          if (!requestedTagIds.every((id) => foundIds.has(id))) {
            throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
          }
        }
      }
      const includeTagNames = input.includeTagNames === undefined
        ? Boolean(existing?.include_tag_names)
        : input.includeTagNames;
      const allowAssistantTagChanges = input.allowAssistantTagChanges === undefined
        ? Boolean(existing?.allow_assistant_tag_changes)
        : input.allowAssistantTagChanges;
      const replaceTags = async (tagIds: string[]): Promise<void> => {
        await tx.query("DELETE FROM outbound_webhook_tags WHERE user_id = $1", [userId]);
        for (const tagId of tagIds) {
          await tx.query(
            "INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2)",
            [userId, tagId],
          );
        }
      };
      if (existing) {
        const chatKind = normalizeOutboundWebhookChatKind(input.chatKind ?? existing.chat_kind);
        await tx.query(
          `UPDATE outbound_webhooks
           SET url = $2, chat_scope = $3, mentions_only = $4, chat_kind = $5,
               include_tag_names = $6, allow_assistant_tag_changes = $7, updated_at = NOW()
           WHERE user_id = $1`,
          [userId, trimmed, chatScope, mentionsOnly, chatKind, includeTagNames, allowAssistantTagChanges],
        );
        if (requestedTagIds !== undefined) await replaceTags(requestedTagIds);
        return { created: false, secret: null };
      }
      const chatKind = normalizeOutboundWebhookChatKind(input.chatKind ?? "all");
      const secret = generateOutboundWebhookSecret();
      await tx.query(
        `INSERT INTO outbound_webhooks
           (user_id, url, secret_enc, enabled, chat_scope, chat_kind, mentions_only, include_tag_names, allow_assistant_tag_changes)
         VALUES ($1, $2, $3, TRUE, $4, $5, $6, $7, $8)`,
        [
          userId,
          trimmed,
          encryptText(this.config.messageEncryptionKey, secret),
          chatScope,
          chatKind,
          mentionsOnly,
          includeTagNames,
          allowAssistantTagChanges,
        ],
      );
      if (requestedTagIds !== undefined && requestedTagIds.length > 0) await replaceTags(requestedTagIds);
      return { created: true, secret };
    });
  }

  async rotateSecret(userId: string): Promise<string> {
    const existing = await this.loadWebhook(userId);
    if (!existing) throw new OutboundWebhookPanelError(OUTBOUND_WEBHOOK_MESSAGES.noWebhookToRotate);
    const secret = generateOutboundWebhookSecret();
    await this.store.db.query(
      "UPDATE outbound_webhooks SET secret_enc = $2, updated_at = NOW() WHERE user_id = $1",
      [userId, encryptText(this.config.messageEncryptionKey, secret)],
    );
    return secret;
  }

  async setEnabled(userId: string, enabled: boolean): Promise<boolean> {
    const result = await this.store.db.query<{ user_id: string }>(
      "UPDATE outbound_webhooks SET enabled = $2, updated_at = NOW() WHERE user_id = $1 RETURNING user_id",
      [userId, enabled],
    );
    return result.rows.length > 0;
  }

  async reactivate(userId: string): Promise<boolean> {
    const result = await this.store.db.query<{ user_id: string }>(
      `UPDATE outbound_webhooks
       SET enabled = TRUE, consecutive_failures = 0, disabled_reason = NULL,
           disabled_at = NULL, updated_at = NOW()
       WHERE user_id = $1 RETURNING user_id`,
      [userId],
    );
    return result.rows.length > 0;
  }

  async deleteWebhook(userId: string): Promise<boolean> {
    const result = await this.store.db.query<{ user_id: string }>(
      "DELETE FROM outbound_webhooks WHERE user_id = $1 RETURNING user_id",
      [userId],
    );
    this.cancelUser(userId);
    await this.store.db.query("DELETE FROM outbound_webhook_deliveries WHERE user_id = $1", [userId]);
    return result.rows.length > 0;
  }
}


