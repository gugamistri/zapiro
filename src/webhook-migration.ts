import type { AccountRow, Store } from "./store.js";
import {
  SIGNED_WEBHOOK_PREFIX,
  signedWebhookId,
  signedWebhookUrl,
  webhookHmacKey,
  webhookIdForAccount,
  withWebhookLock,
} from "./webhook-auth.js";
import { WuzapiError } from "./wuzapi.js";

interface SyncState {
  verified: Map<string, string>;
  running: Promise<WebhookSyncResult> | null;
  lastFailure: string;
}

export interface WebhookSyncResult {
  migrated: number;
  failed: number;
}

const states = new WeakMap<Store, SyncState>();

async function syncAccount(store: Store, userId: string, state: SyncState): Promise<boolean> {
  return withWebhookLock(store, userId, async () => {
    const account: AccountRow | null = await store.getAccount(userId);
    if (!account) return false;
    const fingerprint = `${account.wuzapi_token_enc}:${account.webhook_secret_hash}`;
    if (state.verified.get(userId) === fingerprint) return false;

    const key = store.config.messageEncryptionKey;
    const id = webhookIdForAccount(key, account);
    if (!id) throw new Error("Configuração de webhook inválida.");
    const token = store.accountToken(account);
    const hmacKey = webhookHmacKey(key, userId, id);
    const url = signedWebhookUrl(store.config.webhookPublicUrl, id);
    const legacy = signedWebhookId(account) === null;

    if (legacy) {
      // Primeiro configura a chave nova. Se falhar, a URL antiga continua intacta.
      await store.wuzapi.setWebhookHmac(token, hmacKey);
      // POST /webhook sem events preserva as assinaturas existentes.
      await store.wuzapi.setWebhook(token, url);
      const marker = SIGNED_WEBHOOK_PREFIX + id;
      const updated = await store.db.query<{ user_id: string }>(
        `UPDATE wa_accounts SET webhook_secret_hash = $3
          WHERE user_id = $1 AND webhook_secret_hash = $2 AND wuzapi_token_enc = $4
          RETURNING user_id`,
        [userId, account.webhook_secret_hash, marker, account.wuzapi_token_enc],
      );
      if (updated.rows.length === 0) {
        const latest = await store.getAccount(userId);
        if (latest) throw new Error("Conta alterada durante a migração do webhook.");
        return false;
      }
      state.verified.set(userId, `${account.wuzapi_token_enc}:${marker}`);
      return true;
    }

    // Conta já migrada: confere uma vez por processo e corrige divergências,
    // sem gerar outra chave.
    const current = await store.wuzapi.getWebhookSecurity(token);
    if (!current.hmacConfigured) await store.wuzapi.setWebhookHmac(token, hmacKey);
    if (current.webhook !== url) await store.wuzapi.setWebhook(token, url);
    state.verified.set(userId, fingerprint);
    return false;
  });
}

/**
 * Migra e confere os webhooks de todas as contas. Idempotente: chamadas seguintes
 * no mesmo processo só tentam novamente as contas que falharam.
 */
export async function syncWebhooks(store: Store): Promise<WebhookSyncResult> {
  let state = states.get(store);
  if (!state) {
    state = { verified: new Map(), running: null, lastFailure: "" };
    states.set(store, state);
  }
  const s = state;
  if (s.running) return s.running;
  s.running = (async () => {
    const result: WebhookSyncResult = { migrated: 0, failed: 0 };
    const failures = new Set<string>();
    try {
      const accounts = await store.db.query<{ user_id: string }>("SELECT user_id FROM wa_accounts ORDER BY created_at");
      const existing = new Set(accounts.rows.map((row) => row.user_id));
      for (const id of s.verified.keys()) {
        if (!existing.has(id)) s.verified.delete(id);
      }
      for (const { user_id } of accounts.rows) {
        try {
          if (await syncAccount(store, user_id, s)) result.migrated += 1;
        } catch (error) {
          result.failed += 1;
          // Não registra a mensagem original: a URL legada contém o segredo.
          failures.add(error instanceof WuzapiError ? `WuzAPI HTTP ${error.status}` : "erro interno");
        }
      }
      if (result.migrated > 0) {
        console.log(`webhooks: ${result.migrated} conta(s) migrada(s) para HMAC; segredo antigo invalidado.`);
      }
      const failure = result.failed > 0 ? `${result.failed}: ${[...failures].join(", ")}` : "";
      if (failure && failure !== s.lastFailure) {
        console.error(
          `webhooks: falha ao sincronizar ${result.failed} conta(s) (${[...failures].join(", ")}). Nova tentativa automática. ` +
          "Confira se o WuzAPI está disponível e se WUZAPI_GLOBAL_ENCRYPTION_KEY tem exatamente 32 caracteres.",
        );
      }
      s.lastFailure = failure;
      return result;
    } finally {
      s.running = null;
    }
  })();
  return s.running;
}
