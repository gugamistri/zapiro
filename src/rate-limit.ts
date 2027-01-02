export type RateLimitBucket =
  | "oauth_register"
  | "oauth_token"
  | "oauth_authorize"
  | "pair"
  | "webhook"
  | "mcp"
  | "media_upload"
  | "media_send"
  | "tags_panel"
  | "tags_mcp"
  | "tags_mcp_delete";

export interface RateLimitRule {
  windowMs: number;
  max: number;
}

export type RateLimitRuleSpec = RateLimitRule | readonly RateLimitRule[];

export interface RateLimitOptions {
  disabled?: boolean;
  limits?: Partial<Record<RateLimitBucket, RateLimitRuleSpec>>;
  /** Relógio injetável para testes; o padrão é Date.now(). */
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

const DEFAULT_LIMITS: Record<RateLimitBucket, RateLimitRule> = {
  oauth_register: { windowMs: 10 * 60_000, max: 20 },
  oauth_token: { windowMs: 10 * 60_000, max: 60 },
  oauth_authorize: { windowMs: 10 * 60_000, max: 60 },
  pair: { windowMs: 15 * 60_000, max: 30 },
  webhook: { windowMs: 60_000, max: 600 },
  mcp: { windowMs: 60_000, max: 300 },
  media_upload: { windowMs: 60_000, max: 60 },
  media_send: { windowMs: 60_000, max: 30 },
  tags_panel: { windowMs: 60_000, max: 60 },
  tags_mcp: { windowMs: 60_000, max: 30 },
  tags_mcp_delete: { windowMs: 60 * 60_000, max: 10 },
};

/** Escritas MCP de tags (manage_tags + tag_chats): 30/min e 200/h por usuário. */
export const TAG_MCP_WRITE_RULES: readonly RateLimitRule[] = [
  { windowMs: 60_000, max: 30 },
  { windowMs: 60 * 60_000, max: 200 },
];

/** Exclusões efetivas via manage_tags delete confirmado: 10/h por usuário. */
export const TAG_MCP_DELETE_RULES: readonly RateLimitRule[] = [
  { windowMs: 60 * 60_000, max: 10 },
];

/** Limite mais rígido para chamadas de webhook sem secret (por IP). */
export const WEBHOOK_IP_RULE: RateLimitRule = { windowMs: 60_000, max: 30 };

const MAX_ENTRIES = 10_000;

interface Entry {
  count: number;
  resetAt: number;
}

function isRuleArray(value: RateLimitRuleSpec | undefined): value is readonly RateLimitRule[] {
  return Array.isArray(value);
}

/** Contador em memória por app: janelas fixas por bucket + identidade. */
export class RateLimiter {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;

  constructor(private readonly options: RateLimitOptions = {}, maxEntries = MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private configured(bucket: RateLimitBucket): RateLimitRuleSpec | undefined {
    return this.options.limits?.[bucket];
  }

  private ruleFor(bucket: RateLimitBucket, fallback?: RateLimitRule): RateLimitRule {
    const configured = this.configured(bucket);
    if (isRuleArray(configured)) return configured[0] ?? fallback ?? DEFAULT_LIMITS[bucket];
    return configured ?? fallback ?? DEFAULT_LIMITS[bucket];
  }

  private rulesFor(bucket: RateLimitBucket, defaults: readonly RateLimitRule[]): readonly RateLimitRule[] {
    const configured = this.configured(bucket);
    if (configured === undefined) return defaults;
    return isRuleArray(configured) ? configured : [configured];
  }

  private windowKey(
    bucket: RateLimitBucket,
    identity: string,
    rule: RateLimitRule,
    index: number,
    total: number,
  ): string {
    const base = `${bucket}:${identity}`;
    return total === 1 ? base : `${base}:${index}:${rule.windowMs}`;
  }

  consume(bucket: RateLimitBucket, identity: string, fallback?: RateLimitRule): RateLimitDecision {
    if (this.options.disabled) return { allowed: true, retryAfterSeconds: 0 };
    const rule = this.ruleFor(bucket, fallback);
    const now = this.now();
    const key = `${bucket}:${identity}`;
    let entry = this.entries.get(key);
    if (entry && entry.resetAt <= now) {
      this.entries.delete(key);
      entry = undefined;
    }
    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        const retryAfterSeconds = this.evict(now);
        if (this.entries.size >= this.maxEntries) {
          return { allowed: false, retryAfterSeconds };
        }
      }
      entry = { count: 0, resetAt: now + rule.windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= rule.max) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    entry.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Verifica todas as janelas sem consumir nem criar entradas.
   * Limpa somente janelas expiradas e calcula retryAfterSeconds sem evictar contadores vivos.
   */
  peekWindows(
    bucket: RateLimitBucket,
    identity: string,
    defaultRules: readonly RateLimitRule[],
  ): RateLimitDecision {
    if (this.options.disabled) return { allowed: true, retryAfterSeconds: 0 };
    const rules = this.rulesFor(bucket, defaultRules);
    if (rules.length === 0) return { allowed: true, retryAfterSeconds: 0 };
    const now = this.now();
    let retryAfterSeconds = 0;
    for (let index = 0; index < rules.length; index += 1) {
      const rule = rules[index]!;
      const key = this.windowKey(bucket, identity, rule, index, rules.length);
      const entry = this.entries.get(key);
      if (!entry) continue;
      if (entry.resetAt <= now) {
        this.entries.delete(key);
        continue;
      }
      if (entry.count >= rule.max) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        );
      }
    }
    if (retryAfterSeconds > 0) return { allowed: false, retryAfterSeconds };
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Verifica todas as janelas antes de consumir: se alguma estiver esgotada,
   * nenhuma é incrementada e retryAfterSeconds é a maior espera entre elas.
   */
  consumeWindows(
    bucket: RateLimitBucket,
    identity: string,
    defaultRules: readonly RateLimitRule[],
  ): RateLimitDecision {
    if (this.options.disabled) return { allowed: true, retryAfterSeconds: 0 };
    const rules = this.rulesFor(bucket, defaultRules);
    if (rules.length === 0) return { allowed: true, retryAfterSeconds: 0 };
    const now = this.now();
    const windows = rules.map((rule, index) => ({
      key: this.windowKey(bucket, identity, rule, index, rules.length),
      rule,
      entry: this.entries.get(this.windowKey(bucket, identity, rule, index, rules.length)),
    }));
    let retryAfterSeconds = 0;
    for (const window of windows) {
      const entry = window.entry;
      if (!entry || entry.resetAt <= now) continue;
      if (entry.count >= window.rule.max) {
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        );
      }
    }
    if (retryAfterSeconds > 0) return { allowed: false, retryAfterSeconds };
    const missing = windows.filter((window) => !window.entry || window.entry.resetAt <= now).length;
    if (missing > 0) {
      const retryAfterSeconds = this.evict(now);
      if (this.entries.size + missing > this.maxEntries) {
        return { allowed: false, retryAfterSeconds };
      }
    }
    for (const window of windows) {
      let entry = this.entries.get(window.key);
      if (!entry) {
        entry = { count: 0, resetAt: now + window.rule.windowMs };
        this.entries.set(window.key, entry);
      }
      entry.count += 1;
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Consulta sem consumir nem criar entrada. Usado para barrar IPs já
   * bloqueados antes de qualquer trabalho caro (ex.: consulta ao Postgres).
   */
  isLimited(bucket: RateLimitBucket, identity: string, fallback?: RateLimitRule): RateLimitDecision {
    if (this.options.disabled) return { allowed: true, retryAfterSeconds: 0 };
    const rule = this.ruleFor(bucket, fallback);
    const now = this.now();
    const key = `${bucket}:${identity}`;
    const entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) return { allowed: true, retryAfterSeconds: 0 };
    if (entry.count >= rule.max) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Remove apenas entradas expiradas; devolve a espera até o menor resetAt vivo. */
  private evict(now: number): number {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key);
    }
    let earliestResetAt = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.resetAt < earliestResetAt) earliestResetAt = entry.resetAt;
    }
    return Number.isFinite(earliestResetAt)
      ? Math.max(1, Math.ceil((earliestResetAt - now) / 1000))
      : 1;
  }
}

export type DeleteQuotaResult<T> =
  | { limited: RateLimitDecision; result?: undefined }
  | { limited?: undefined; result: T };

const TAG_WRITE_MAX_ENTRIES = 20_000;
const TAG_DELETE_MAX_ENTRIES = 10_000;

/**
 * Limitador das escritas MCP de tags, separado do balde do painel.
 * Compartilha as janelas entre todos os assistentes da mesma conta.
 */
export class TagWriteRateLimiter {
  private readonly writeLimiter: RateLimiter;
  private readonly deleteLimiter: RateLimiter;
  private readonly deleteChains = new Map<string, Promise<void>>();

  constructor(
    options: RateLimitOptions = {},
    maxEntries?: number | { write?: number; delete?: number },
  ) {
    const writeMax =
      typeof maxEntries === "number" ? maxEntries : maxEntries?.write ?? TAG_WRITE_MAX_ENTRIES;
    const deleteMax =
      typeof maxEntries === "number" ? maxEntries : maxEntries?.delete ?? TAG_DELETE_MAX_ENTRIES;
    this.writeLimiter = new RateLimiter(options, writeMax);
    this.deleteLimiter = new RateLimiter(options, deleteMax);
  }

  consumeWrite(userId: string): RateLimitDecision {
    return this.writeLimiter.consumeWindows("tags_mcp", userId, TAG_MCP_WRITE_RULES);
  }

  consumeDelete(userId: string): RateLimitDecision {
    return this.deleteLimiter.consumeWindows("tags_mcp_delete", userId, TAG_MCP_DELETE_RULES);
  }

  /**
   * Serializa exclusões da mesma conta: consulta a cota antes de executar,
   * só consome depois que a operação comita e não consome em not_found ou erro.
   */
  async runWithDeleteQuota<T>(
    userId: string,
    run: () => Promise<T>,
  ): Promise<DeleteQuotaResult<T>> {
    const previous = this.deleteChains.get(userId) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(async (): Promise<DeleteQuotaResult<T>> => {
        const preview = this.deleteLimiter.peekWindows(
          "tags_mcp_delete",
          userId,
          TAG_MCP_DELETE_RULES,
        );
        if (!preview.allowed) return { limited: preview };
        const result = await run();
        if (
          result &&
          typeof result === "object" &&
          (result as { notFound?: unknown }).notFound === true
        ) {
          return { result };
        }
        const decision = this.deleteLimiter.consumeWindows(
          "tags_mcp_delete",
          userId,
          TAG_MCP_DELETE_RULES,
        );
        if (!decision.allowed) return { limited: decision };
        return { result };
      });
    const guard = task.then(
      () => undefined,
      () => undefined,
    );
    this.deleteChains.set(userId, guard);
    try {
      return await task;
    } finally {
      if (this.deleteChains.get(userId) === guard) this.deleteChains.delete(userId);
    }
  }
}
