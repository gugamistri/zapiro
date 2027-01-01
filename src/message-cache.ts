import { createClient } from "redis";

/**
 * Cache efêmero de mensagens. Guarda apenas payloads já criptografados
 * (AES-256-GCM) pelo Store, com expiração por mensagem (PXAT) e limite de
 * itens por conversa. Nada aqui é gravado em disco: em produção roda num
 * Redis só em memória (--save "" --appendonly no); em testes/dev usa memória.
 */

export interface CacheWrite {
  userId: string;
  chatHash: string;
  waId: string;
  /** Payload criptografado (inclui sentAt/expiresAt). */
  payload: string;
  sentAtMs: number;
  expiresAtMs: number;
}

export interface CachedEntry {
  chatHash: string;
  waId: string;
  payload: string;
  sentAtMs: number;
  expiresAtMs: number;
}

/**
 * Âncora técnica de uma conversa: só o identificador, a direção e o horário da
 * mensagem mais recente vista (inclusive de conversas bloqueadas). Nunca guarda
 * texto, mídia ou nome. Serve para pedir HistorySync sob demanda ao celular.
 */
export interface TechnicalAnchor {
  waId: string;
  fromMe: boolean;
  sentAtMs: number;
  /** JID real do remetente (para pedir a mensagem de volta ao celular pelo id). */
  senderJid?: string;
}

export interface MessageCache {
  readonly kind: "redis" | "memory";
  /** Grava a âncora se não houver outra mais recente. */
  putAnchor(userId: string, chatHash: string, anchor: TechnicalAnchor, expiresAtMs: number): Promise<void>;
  getAnchor(userId: string, chatHash: string): Promise<TechnicalAnchor | null>;
  /** Remove a âncora; com waId, só remove se a âncora atual apontar para esse waId. */
  deleteAnchor(userId: string, chatHash: string, waId?: string): Promise<void>;
  /** Grava se ainda não existir (dedupe por waId na conversa). Retorna true se gravou. */
  put(entry: CacheWrite, perChatCap: number): Promise<boolean>;
  /** Substitui o payload de uma entrada existente, preservando sentAtMs e a expiração restante. */
  replace(userId: string, chatHash: string, waId: string, payload: string): Promise<boolean>;
  /** Mensagens vivas da conversa, das mais recentes para as mais antigas. */
  listChat(userId: string, chatHash: string, limit: number): Promise<CachedEntry[]>;
  /** Mensagens vivas da conta, das mais recentes para as mais antigas. Sem limite, devolve todas. */
  listUser(userId: string, limit?: number): Promise<CachedEntry[]>;
  /** Remove as mensagens mais antigas da conversa acima do limite e retorna as removidas. */
  trimChat(userId: string, chatHash: string, cap: number): Promise<CachedEntry[]>;
  get(userId: string, chatHash: string, waId: string): Promise<CachedEntry | null>;
  /** Remove todas as mensagens da conta. Retorna quantas estavam vivas. */
  clearUser(userId: string): Promise<number>;
  /** Recalcula a expiração: nova expiração = sentAt + ttlMs. Retorna quantas foram removidas. */
  retimeUser(userId: string, ttlMs: number, nowMs: number): Promise<number>;
  /** Recalcula a validade das âncoras da conta para nowMs + ttlMs (segue a retenção). */
  retimeAnchors(userId: string, ttlMs: number, nowMs: number): Promise<void>;
  /** Remove entradas vencidas remanescentes (o Redis já expira sozinho). */
  purgeExpired(nowMs: number): Promise<number>;
  /** Início do processo do cache (Redis), quando detectável; null se não houver como saber. */
  startedAtMs?(): Promise<number | null>;
  /**
   * Marcador de época: existe enquanto o cache mantém os dados. Some quando o Redis
   * é recriado/reiniciado (sem persistência) ou quando o processo reinicia sem Redis.
   */
  readEpochMarker?(): Promise<string | null>;
  /** Grava o marcador só se ainda não existir; devolve o valor vigente. */
  ensureEpochMarker?(value: string): Promise<string>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const PREFIX = "wamcp:msg";

function userKeysKey(userId: string): string {
  return `${PREFIX}:u:${userId}`;
}
function chatIndexKey(userId: string, chatHash: string): string {
  return `${PREFIX}:z:${userId}:${chatHash}`;
}
function messageKey(userId: string, chatHash: string, waId: string): string {
  return `${PREFIX}:m:${userId}:${chatHash}:${encodeURIComponent(waId)}`;
}
const ANCHOR_PREFIX = "wamcp:anc";
function anchorKey(userId: string, chatHash: string): string {
  return `${ANCHOR_PREFIX}:${userId}:${chatHash}`;
}
function anchorIndexKey(userId: string): string {
  return `${ANCHOR_PREFIX}:u:${userId}`;
}
function normalizeAnchor(anchor: TechnicalAnchor): TechnicalAnchor {
  const senderJid = anchor.senderJid?.trim();
  return {
    waId: anchor.waId,
    fromMe: anchor.fromMe,
    sentAtMs: anchor.sentAtMs,
    ...(senderJid ? { senderJid } : {}),
  };
}
function parseAnchor(value: string | null | undefined): TechnicalAnchor | null {
  if (!value) return null;
  try {
    const raw = JSON.parse(value) as { w?: unknown; f?: unknown; s?: unknown; p?: unknown };
    if (typeof raw.w !== "string" || typeof raw.s !== "number") return null;
    const senderJid = typeof raw.p === "string" && raw.p.trim() ? raw.p.trim() : undefined;
    return { waId: raw.w, fromMe: raw.f === true, sentAtMs: raw.s, ...(senderJid ? { senderJid } : {}) };
  } catch {
    return null;
  }
}
function encodeAnchor(anchor: TechnicalAnchor): string {
  const normalized = normalizeAnchor(anchor);
  return JSON.stringify({
    w: normalized.waId,
    f: normalized.fromMe,
    s: normalized.sentAtMs,
    ...(normalized.senderJid ? { p: normalized.senderJid } : {}),
  });
}
function preserveAnchorSender(existing: TechnicalAnchor, next: TechnicalAnchor): TechnicalAnchor {
  if (!next.senderJid && existing.senderJid && existing.waId === next.waId) {
    return { ...next, senderJid: existing.senderJid };
  }
  return next;
}

// ---------------------------------------------------------------------------
// Memória (testes/dev)
// ---------------------------------------------------------------------------

interface MemoryRecord {
  userId: string;
  chatHash: string;
  waId: string;
  payload: string;
  sentAtMs: number;
  expiresAtMs: number;
}

export class MemoryMessageCache implements MessageCache {
  readonly kind = "memory" as const;
  private readonly records = new Map<string, MemoryRecord>();
  private readonly anchors = new Map<string, { userId: string; anchor: TechnicalAnchor; expiresAtMs: number }>();
  private readonly processStartedAtMs = Date.now() - Math.floor(process.uptime() * 1000);

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly startedAt: (() => number | null) | null = null,
  ) {}

  async putAnchor(userId: string, chatHash: string, anchor: TechnicalAnchor, expiresAtMs: number): Promise<void> {
    if (expiresAtMs <= this.now()) return;
    const key = anchorKey(userId, chatHash);
    const existing = this.anchors.get(key);
    const incoming = normalizeAnchor(anchor);
    if (existing && existing.expiresAtMs > this.now() && existing.anchor.sentAtMs > incoming.sentAtMs) {
      // Mantém a mais recente, mas renova a validade da janela.
      existing.expiresAtMs = Math.max(existing.expiresAtMs, expiresAtMs);
      return;
    }
    const next = existing && existing.expiresAtMs > this.now()
      ? preserveAnchorSender(existing.anchor, incoming)
      : incoming;
    this.anchors.set(key, { userId, anchor: next, expiresAtMs });
  }

  async getAnchor(userId: string, chatHash: string): Promise<TechnicalAnchor | null> {
    const key = anchorKey(userId, chatHash);
    const record = this.anchors.get(key);
    if (!record) return null;
    if (record.expiresAtMs <= this.now()) {
      this.anchors.delete(key);
      return null;
    }
    return { ...record.anchor };
  }

  async deleteAnchor(userId: string, chatHash: string, waId?: string): Promise<void> {
    const key = anchorKey(userId, chatHash);
    const record = this.anchors.get(key);
    if (!record) return;
    if (waId !== undefined && record.anchor.waId !== waId) return;
    this.anchors.delete(key);
  }

  private alive(record: MemoryRecord, nowMs = this.now()): boolean {
    return record.expiresAtMs > nowMs;
  }

  private dropExpired(): void {
    const nowMs = this.now();
    for (const [key, record] of this.records) {
      if (!this.alive(record, nowMs)) this.records.delete(key);
    }
  }

  async put(entry: CacheWrite, perChatCap: number): Promise<boolean> {
    if (entry.expiresAtMs <= this.now()) return false;
    const key = messageKey(entry.userId, entry.chatHash, entry.waId);
    const existing = this.records.get(key);
    if (existing && this.alive(existing)) return false;
    this.records.set(key, { ...entry });
    const chat = [...this.records.values()]
      .filter((r) => r.userId === entry.userId && r.chatHash === entry.chatHash && this.alive(r))
      .sort((a, b) => b.sentAtMs - a.sentAtMs);
    for (const extra of chat.slice(Math.max(1, perChatCap))) {
      this.records.delete(messageKey(extra.userId, extra.chatHash, extra.waId));
    }
    return true;
  }

  private sorted(filter: (r: MemoryRecord) => boolean): CachedEntry[] {
    this.dropExpired();
    return [...this.records.values()]
      .filter(filter)
      .sort((a, b) => b.sentAtMs - a.sentAtMs)
      .map((r) => ({
        chatHash: r.chatHash,
        waId: r.waId,
        payload: r.payload,
        sentAtMs: r.sentAtMs,
        expiresAtMs: r.expiresAtMs,
      }));
  }

  async listChat(userId: string, chatHash: string, limit: number): Promise<CachedEntry[]> {
    return this.sorted((r) => r.userId === userId && r.chatHash === chatHash).slice(0, limit);
  }

  async listUser(userId: string, limit?: number): Promise<CachedEntry[]> {
    const entries = this.sorted((r) => r.userId === userId);
    return limit === undefined ? entries : entries.slice(0, limit);
  }

  async trimChat(userId: string, chatHash: string, cap: number): Promise<CachedEntry[]> {
    const chat = this.sorted((r) => r.userId === userId && r.chatHash === chatHash);
    const extra = chat.slice(Math.max(1, cap));
    for (const entry of extra) {
      this.records.delete(messageKey(userId, entry.chatHash, entry.waId));
    }
    return extra;
  }

  async replace(userId: string, chatHash: string, waId: string, payload: string): Promise<boolean> {
    const key = messageKey(userId, chatHash, waId);
    const record = this.records.get(key);
    if (!record || !this.alive(record)) {
      if (record) this.records.delete(key);
      return false;
    }
    record.payload = payload;
    return true;
  }

  async get(userId: string, chatHash: string, waId: string): Promise<CachedEntry | null> {
    const record = this.records.get(messageKey(userId, chatHash, waId));
    if (!record || !this.alive(record)) return null;
    return { chatHash, waId, payload: record.payload, sentAtMs: record.sentAtMs, expiresAtMs: record.expiresAtMs };
  }

  async clearUser(userId: string): Promise<number> {
    for (const [key, record] of this.anchors) {
      if (record.userId === userId) this.anchors.delete(key);
    }
    let removed = 0;
    for (const [key, record] of this.records) {
      if (record.userId !== userId) continue;
      if (this.alive(record)) removed += 1;
      this.records.delete(key);
    }
    return removed;
  }

  async retimeUser(userId: string, ttlMs: number, nowMs: number): Promise<number> {
    let removed = 0;
    for (const [key, record] of this.records) {
      if (record.userId !== userId || !this.alive(record, nowMs)) continue;
      const next = record.sentAtMs + ttlMs;
      if (next <= nowMs) {
        this.records.delete(key);
        removed += 1;
      } else {
        record.expiresAtMs = next;
      }
    }
    return removed;
  }

  async retimeAnchors(userId: string, ttlMs: number, nowMs: number): Promise<void> {
    for (const [key, record] of this.anchors) {
      if (record.userId !== userId) continue;
      if (record.expiresAtMs <= nowMs) {
        this.anchors.delete(key);
      } else {
        record.expiresAtMs = nowMs + ttlMs;
      }
    }
  }

  async purgeExpired(nowMs: number): Promise<number> {
    let removed = 0;
    for (const [key, record] of this.anchors) {
      if (record.expiresAtMs <= nowMs) this.anchors.delete(key);
    }
    for (const [key, record] of this.records) {
      if (record.expiresAtMs <= nowMs) {
        this.records.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async startedAtMs(): Promise<number | null> {
    try {
      // Sem Redis, o cache vive no processo: o início é o do próprio processo.
      const value = this.startedAt ? this.startedAt() : this.processStartedAtMs;
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  private epochMarker: string | null = null;

  async readEpochMarker(): Promise<string | null> {
    return this.epochMarker;
  }

  async ensureEpochMarker(value: string): Promise<string> {
    if (this.epochMarker === null) this.epochMarker = value;
    return this.epochMarker;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Redis (produção) — somente memória
// ---------------------------------------------------------------------------

type RedisConn = import("redis").RedisClientType;

const EPOCH_MARKER_KEY = "zapiro:cache-epoch";

export class RedisMessageCache implements MessageCache {
  readonly kind = "redis" as const;
  private constructor(private readonly client: RedisConn) {}

  static async connect(url: string): Promise<RedisMessageCache> {
    const client = createClient({
      url,
      socket: {
        connectTimeout: 5000,
        reconnectStrategy: (retries) => Math.min(1000 + retries * 500, 5000),
      },
    });
    client.on("error", (error: unknown) => {
      console.error("redis: erro de conexão", error instanceof Error ? error.message : error);
    });
    await client.connect();
    return new RedisMessageCache(client);
  }

  async putAnchor(userId: string, chatHash: string, anchor: TechnicalAnchor, expiresAtMs: number): Promise<void> {
    const ttl = expiresAtMs - Date.now();
    if (ttl <= 0) return;
    const key = anchorKey(userId, chatHash);
    const existing = parseAnchor(await this.client.get(key));
    if (existing && existing.sentAtMs > anchor.sentAtMs) {
      await this.client.pExpire(key, ttl, "GT");
    } else {
      const incoming = normalizeAnchor(anchor);
      const next = existing ? preserveAnchorSender(existing, incoming) : incoming;
      await this.client.set(key, encodeAnchor(next), { PX: ttl });
    }
    const index = anchorIndexKey(userId);
    await this.client.sAdd(index, key);
    await this.client.pExpire(index, Math.max(ttl, 1000), "GT");
  }

  async getAnchor(userId: string, chatHash: string): Promise<TechnicalAnchor | null> {
    return parseAnchor(await this.client.get(anchorKey(userId, chatHash)));
  }

  async deleteAnchor(userId: string, chatHash: string, waId?: string): Promise<void> {
    const key = anchorKey(userId, chatHash);
    if (waId !== undefined) {
      const existing = parseAnchor(await this.client.get(key));
      if (!existing || existing.waId !== waId) return;
    }
    await this.client.del(key);
    await this.client.sRem(anchorIndexKey(userId), key);
  }

  private async dropFromIndexes(userId: string, chatHash: string, waIds: string[]): Promise<void> {
    if (waIds.length === 0) return;
    await this.client.zRem(chatIndexKey(userId, chatHash), waIds);
    await this.client.sRem(
      userKeysKey(userId),
      waIds.map((waId) => messageKey(userId, chatHash, waId)),
    );
  }

  private async loadKeys(userId: string, keys: string[]): Promise<CachedEntry[]> {
    if (keys.length === 0) return [];
    const values = await this.client.mGet(keys);
    const out: CachedEntry[] = [];
    const missingByChat = new Map<string, string[]>();
    keys.forEach((key, i) => {
      const value = values[i];
      // key = wamcp:msg:m:{userId}:{chatHash}:{waIdEnc}
      const parts = key.split(":");
      const chatHash = parts[4] ?? "";
      const waId = decodeURIComponent(parts.slice(5).join(":"));
      if (value == null) {
        const list = missingByChat.get(chatHash) ?? [];
        list.push(waId);
        missingByChat.set(chatHash, list);
        return;
      }
      try {
        const meta = JSON.parse(value) as { p: string; s: number; e: number };
        out.push({ chatHash, waId, payload: meta.p, sentAtMs: meta.s, expiresAtMs: meta.e });
      } catch {
        // entrada corrompida: ignora
      }
    });
    for (const [chatHash, waIds] of missingByChat) {
      await this.dropFromIndexes(userId, chatHash, waIds);
    }
    return out.sort((a, b) => b.sentAtMs - a.sentAtMs);
  }

  async put(entry: CacheWrite, perChatCap: number): Promise<boolean> {
    const ttl = entry.expiresAtMs - Date.now();
    if (ttl <= 0) return false;
    const key = messageKey(entry.userId, entry.chatHash, entry.waId);
    const stored = await this.client.set(key, JSON.stringify({ p: entry.payload, s: entry.sentAtMs, e: entry.expiresAtMs }), {
      NX: true,
      PX: ttl,
    });
    if (stored !== "OK") return false;
    const index = chatIndexKey(entry.userId, entry.chatHash);
    const userKeys = userKeysKey(entry.userId);
    await this.client.zAdd(index, { score: entry.sentAtMs, value: entry.waId });
    await this.client.sAdd(userKeys, key);
    // Índices expiram junto com a janela; membros órfãos são limpos na leitura.
    const indexTtl = Math.max(ttl, 1000);
    await this.client.pExpire(index, indexTtl, "GT");
    await this.client.pExpire(userKeys, indexTtl, "GT");

    const cap = Math.max(1, perChatCap);
    const count = await this.client.zCard(index);
    if (count > cap) {
      const extra = await this.client.zRange(index, 0, count - cap - 1);
      if (extra.length > 0) {
        await this.client.del(extra.map((waId: string) => messageKey(entry.userId, entry.chatHash, waId)));
        await this.dropFromIndexes(entry.userId, entry.chatHash, extra);
      }
    }
    return true;
  }

  async listChat(userId: string, chatHash: string, limit: number): Promise<CachedEntry[]> {
    // Lê um pouco além do limite para compensar membros órfãos.
    const ids = await this.client.zRange(chatIndexKey(userId, chatHash), 0, limit + 50, { REV: true });
    const entries = await this.loadKeys(
      userId,
      ids.map((waId) => messageKey(userId, chatHash, waId)),
    );
    return entries.slice(0, limit);
  }

  async listUser(userId: string, limit?: number): Promise<CachedEntry[]> {
    const keys = await this.client.sMembers(userKeysKey(userId));
    const entries = await this.loadKeys(userId, keys);
    return limit === undefined ? entries : entries.slice(0, limit);
  }

  async trimChat(userId: string, chatHash: string, cap: number): Promise<CachedEntry[]> {
    const index = chatIndexKey(userId, chatHash);
    const ids = await this.client.zRange(index, 0, -1);
    if (ids.length === 0) return [];
    const entries = await this.loadKeys(
      userId,
      ids.map((waId) => messageKey(userId, chatHash, waId)),
    );
    // zRange devolve do mais antigo para o mais novo: o excedente são os primeiros.
    entries.sort((a, b) => a.sentAtMs - b.sentAtMs);
    const keep = Math.max(1, cap);
    const extra = entries.length > keep ? entries.slice(0, entries.length - keep) : [];
    if (extra.length === 0) return [];
    await this.client.del(extra.map((entry) => messageKey(userId, chatHash, entry.waId)));
    await this.dropFromIndexes(userId, chatHash, extra.map((entry) => entry.waId));
    return extra;
  }

  async replace(userId: string, chatHash: string, waId: string, payload: string): Promise<boolean> {
    const key = messageKey(userId, chatHash, waId);
    const current = await this.client.get(key);
    if (!current) return false;
    try {
      const meta = JSON.parse(current) as { p: string; s: number; e: number };
      // KEEPTTL preserva exatamente o tempo restante da entrada original.
      const updated = JSON.stringify({ p: payload, s: meta.s, e: meta.e });
      const result = await this.client.set(key, updated, { XX: true, KEEPTTL: true });
      return result === "OK";
    } catch {
      return false;
    }
  }

  async get(userId: string, chatHash: string, waId: string): Promise<CachedEntry | null> {
    const entries = await this.loadKeys(userId, [messageKey(userId, chatHash, waId)]);
    return entries[0] ?? null;
  }

  async clearUser(userId: string): Promise<number> {
    const userKeys = userKeysKey(userId);
    const keys = await this.client.sMembers(userKeys);
    const alive = keys.length > 0 ? (await this.client.mGet(keys)).filter((v: string | null) => v != null).length : 0;
    const indexes = new Set<string>();
    for (const key of keys) {
      const chatHash = key.split(":")[4];
      if (chatHash) indexes.add(chatIndexKey(userId, chatHash));
    }
    const anchorIndex = anchorIndexKey(userId);
    const anchorKeys = await this.client.sMembers(anchorIndex);
    const toDelete = [...keys, ...indexes, userKeys, ...anchorKeys, anchorIndex];
    if (toDelete.length > 0) await this.client.del(toDelete);
    return alive;
  }

  async retimeUser(userId: string, ttlMs: number, nowMs: number): Promise<number> {
    const entries = await this.listUser(userId);
    let removed = 0;
    const chatExpiry = new Map<string, number>();
    let userExpiry = 0;
    for (const entry of entries) {
      const key = messageKey(userId, entry.chatHash, entry.waId);
      const next = entry.sentAtMs + ttlMs;
      if (next <= nowMs) {
        await this.client.del(key);
        await this.dropFromIndexes(userId, entry.chatHash, [entry.waId]);
        removed += 1;
        continue;
      }
      await this.client.set(key, JSON.stringify({ p: entry.payload, s: entry.sentAtMs, e: next }), { PXAT: next });
      chatExpiry.set(entry.chatHash, Math.max(chatExpiry.get(entry.chatHash) ?? 0, next));
      userExpiry = Math.max(userExpiry, next);
    }
    // Índices acompanham a nova expiração (inclusive ao aumentar a retenção).
    for (const [chatHash, expiry] of chatExpiry) {
      await this.client.pExpireAt(chatIndexKey(userId, chatHash), expiry);
    }
    if (userExpiry > nowMs) {
      await this.client.pExpireAt(userKeysKey(userId), userExpiry);
    }
    return removed;
  }

  async retimeAnchors(userId: string, ttlMs: number, nowMs: number): Promise<void> {
    const expiry = nowMs + ttlMs;
    if (expiry <= nowMs) return;
    const index = anchorIndexKey(userId);
    const keys = await this.client.sMembers(index);
    if (keys.length === 0) return;
    await Promise.all(keys.map((key) => this.client.pExpireAt(key, expiry)));
    await this.client.pExpireAt(index, expiry);
  }

  async purgeExpired(): Promise<number> {
    // O Redis remove sozinho as chaves vencidas (PX). Índices órfãos são limpos nas leituras.
    return 0;
  }

  async startedAtMs(): Promise<number | null> {
    try {
      const info = await this.client.info("server");
      const match = /^uptime_in_seconds:(\d+)\s*$/m.exec(info);
      if (!match) return null;
      const seconds = Number(match[1]);
      if (!Number.isFinite(seconds) || seconds < 0) return null;
      return Date.now() - seconds * 1000;
    } catch {
      return null;
    }
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.client.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async readEpochMarker(): Promise<string | null> {
    return await this.client.get(EPOCH_MARKER_KEY);
  }

  async ensureEpochMarker(value: string): Promise<string> {
    await this.client.set(EPOCH_MARKER_KEY, value, { NX: true });
    return (await this.client.get(EPOCH_MARKER_KEY)) ?? value;
  }

  async close(): Promise<void> {
    if (this.client.isOpen) await this.client.close();
  }
}

export async function createMessageCache(redisUrl: string | null): Promise<MessageCache> {
  if (!redisUrl) return new MemoryMessageCache();
  return RedisMessageCache.connect(redisUrl);
}
