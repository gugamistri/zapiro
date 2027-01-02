export type RateLimitBucket =
  | "oauth_register"
  | "oauth_token"
  | "oauth_authorize"
  | "pair"
  | "webhook"
  | "mcp"
  | "media_upload"
  | "media_send"
  | "tags_panel";

export interface RateLimitRule {
  windowMs: number;
  max: number;
}

export interface RateLimitOptions {
  disabled?: boolean;
  limits?: Partial<Record<RateLimitBucket, RateLimitRule>>;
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
};

/** Limite mais rígido para chamadas de webhook sem secret (por IP). */
export const WEBHOOK_IP_RULE: RateLimitRule = { windowMs: 60_000, max: 30 };

const MAX_ENTRIES = 10_000;

interface Entry {
  count: number;
  resetAt: number;
}

/** Contador em memória por app: uma janela fixa por bucket + identidade. */
export class RateLimiter {
  private readonly entries = new Map<string, Entry>();
  private readonly maxEntries: number;

  constructor(private readonly options: RateLimitOptions = {}, maxEntries = MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  private ruleFor(bucket: RateLimitBucket, fallback?: RateLimitRule): RateLimitRule {
    return this.options.limits?.[bucket] ?? fallback ?? DEFAULT_LIMITS[bucket];
  }

  consume(bucket: RateLimitBucket, identity: string, fallback?: RateLimitRule): RateLimitDecision {
    if (this.options.disabled) return { allowed: true, retryAfterSeconds: 0 };
    const rule = this.ruleFor(bucket, fallback);
    const now = Date.now();
    const key = `${bucket}:${identity}`;
    let entry = this.entries.get(key);
    if (entry && entry.resetAt <= now) {
      this.entries.delete(key);
      entry = undefined;
    }
    if (!entry) {
      if (this.entries.size >= this.maxEntries) this.evict(now);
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
   * Consulta sem consumir nem criar entrada. Usado para barrar IPs já
   * bloqueados antes de qualquer trabalho caro (ex.: consulta ao Postgres).
   */
  isLimited(bucket: RateLimitBucket, identity: string, fallback?: RateLimitRule): RateLimitDecision {
    if (this.options.disabled) return { allowed: true, retryAfterSeconds: 0 };
    const rule = this.ruleFor(bucket, fallback);
    const now = Date.now();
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

  private evict(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
