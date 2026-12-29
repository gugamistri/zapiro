import { createHmac, randomBytes } from "node:crypto";
import { keyedHash, safeEqual } from "./crypto.js";
import type { AccountRow, Store } from "./store.js";

export const SIGNED_WEBHOOK_PREFIX = "hmac-v1:";
const ID_PATTERN = /^[0-9a-f]{32}$/;

export function newWebhookId(): string {
  return randomBytes(16).toString("hex");
}

export function signedWebhookId(account: Pick<AccountRow, "webhook_secret_hash">): string | null {
  const value = account.webhook_secret_hash;
  if (!value.startsWith(SIGNED_WEBHOOK_PREFIX)) return null;
  const id = value.slice(SIGNED_WEBHOOK_PREFIX.length);
  return ID_PATTERN.test(id) ? id : null;
}

/**
 * Identificador opaco da URL. Para conta legada, deriva o identificador da transição
 * do estado atual: assim, mesmo após uma interrupção no meio da migração, o app
 * aceita o novo webhook assinado antes de gravar a troca definitiva.
 */
export function webhookIdForAccount(key: Buffer, account: Pick<AccountRow, "user_id" | "webhook_secret_hash">): string | null {
  const current = signedWebhookId(account);
  if (current) return current;
  if (account.webhook_secret_hash.startsWith(SIGNED_WEBHOOK_PREFIX)) return null;
  return keyedHash(key, "webhook-id-v1", JSON.stringify([account.user_id, account.webhook_secret_hash])).slice(0, 32);
}

/** Chave HMAC exclusiva da conta. Não é transmitida na URL do webhook. */
export function webhookHmacKey(key: Buffer, userId: string, webhookId: string): string {
  return keyedHash(key, "webhook-hmac-v1", JSON.stringify([userId, webhookId]));
}

export function signedWebhookUrl(base: string, webhookId: string): string {
  return `${base}?account=${encodeURIComponent(webhookId)}`;
}

export function validWebhookId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export function validSignatureFormat(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function verifyWebhookSignature(key: string, raw: Buffer, signature: string): boolean {
  if (!validSignatureFormat(signature)) return false;
  const expected = createHmac("sha256", key).update(raw).digest("hex");
  return safeEqual(signature, expected);
}

export async function findAccountByWebhookId(store: Store, id: string): Promise<AccountRow | null> {
  // Uma única consulta: não perde a conta se a migração concluir durante a busca.
  const result = await store.db.query<AccountRow>(
    `SELECT * FROM wa_accounts
      WHERE webhook_secret_hash = $1 OR webhook_secret_hash NOT LIKE 'hmac-v1:%'`,
    [SIGNED_WEBHOOK_PREFIX + id],
  );
  for (const account of result.rows) {
    const candidate = webhookIdForAccount(store.config.messageEncryptionKey, account);
    if (candidate && safeEqual(candidate, id)) return account;
  }
  return null;
}

const queues = new WeakMap<Store, Map<string, Promise<unknown>>>();

/** Serializa alterações do webhook da mesma conta, sem guardar estado após terminar. */
export async function withWebhookLock<T>(store: Store, userId: string, fn: () => Promise<T>): Promise<T> {
  let queue = queues.get(store);
  if (!queue) {
    queue = new Map();
    queues.set(store, queue);
  }
  const previous = queue.get(userId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(fn);
  queue.set(userId, current);
  try {
    return await current;
  } finally {
    if (queue.get(userId) === current) queue.delete(userId);
  }
}
