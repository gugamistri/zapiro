import type { AppConfig } from "./config.js";
import { encryptText, keyedHash, randomToken } from "./crypto.js";
import { newWebhookId, SIGNED_WEBHOOK_PREFIX, signedWebhookUrl, webhookHmacKey, withWebhookLock } from "./webhook-auth.js";
import { normalizePhone, phoneFromJid } from "./phone.js";
import type { Store } from "./store.js";
import { formatPairingCode, WuzapiError } from "./wuzapi.js";

/** Contas cujo histórico no WuzAPI já foi desligado neste processo. */
const historyDisabled = new Set<string>();

/**
 * Intervalos usados no pareamento. São ajustáveis para testes rápidos; os
 * padrões mantêm uma espera saudável em produção.
 */
export interface PairingTiming {
  connectIntervalMs?: number;
  connectTimeoutMs?: number;
  qrIntervalMs?: number;
  qrTimeoutMs?: number;
  /** Atrasos entre tentativas de pairPhone (o tamanho define o nº de retries). */
  pairRetryDelaysMs?: readonly number[];
}

export const PAIRING_TIMING = {
  connectIntervalMs: 250,
  connectTimeoutMs: 8000,
  qrIntervalMs: 250,
  qrTimeoutMs: 3000,
  pairRetryDelaysMs: [400, 800] as readonly number[],
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientPairingError(error: unknown): boolean {
  if (error instanceof WuzapiError && error.status === 500) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b500\b/.test(message) || /no session|not connected|websocket/i.test(message);
}

/**
 * POST /session/connect com Immediate:true responde 200 antes de o WebSocket
 * do WhatsApp abrir; parear ou pedir QR logo em seguida falha com 500. Aqui a
 * conexão é disparada e aguardamos /session/status reportar connected:true.
 */
export async function ensureConnectedSession(
  store: Store,
  token: string,
  timing: PairingTiming & { intervalMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const intervalMs = timing.intervalMs ?? timing.connectIntervalMs ?? PAIRING_TIMING.connectIntervalMs;
  const timeoutMs = timing.timeoutMs ?? timing.connectTimeoutMs ?? PAIRING_TIMING.connectTimeoutMs;
  await store.wuzapi.connect(token);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // Se já estiver conectado, retorna sem esperar.
      if ((await store.wuzapi.status(token)).connected) return;
    } catch {
      // Status transitório enquanto a sessão abre: tenta de novo até o timeout.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  }
  throw new Error("Não foi possível estabelecer a conexão com o WhatsApp a tempo.");
}

async function pairPhoneWithRetry(
  store: Store,
  token: string,
  phone: string,
  timing: PairingTiming,
): Promise<string> {
  const delays = timing.pairRetryDelaysMs ?? PAIRING_TIMING.pairRetryDelaysMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await store.wuzapi.pairPhone(token, phone);
    } catch (error) {
      if (attempt >= delays.length || !isTransientPairingError(error)) throw error;
      await sleep(delays[attempt] ?? 0);
      // A sessão pode ter caído entre as tentativas: reconecta e espera.
      await ensureConnectedSession(store, token, timing);
    }
  }
}

async function waitForQr(store: Store, token: string, timing: PairingTiming): Promise<string | null> {
  const intervalMs = timing.qrIntervalMs ?? PAIRING_TIMING.qrIntervalMs;
  const timeoutMs = timing.qrTimeoutMs ?? PAIRING_TIMING.qrTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const qr = await store.wuzapi.qr(token);
    if (qr) return qr;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await sleep(Math.min(intervalMs, remaining));
  }
}

export async function ensureWuzapiUser(store: Store, config: AppConfig, userId: string): Promise<{ token: string }> {
  const existing = await store.getAccount(userId);
  if (existing) {
    return { token: store.accountToken(existing) };
  }
  const token = randomToken(24);
  const webhookId = newWebhookId();
  const webhook = signedWebhookUrl(config.webhookPublicUrl, webhookId);
  const created = await store.wuzapi.createUser({
    name: `wa-${userId.slice(0, 12)}`,
    token,
    webhook,
    events: "Message,Connected,Disconnected,LoggedOut,PushName,HistorySync",
    hmacKey: webhookHmacKey(config.messageEncryptionKey, userId, webhookId),
  });
  await store.wuzapi.setWebhook(token, webhook);
  // history=0: o WuzAPI não grava mensagens em message_history.
  await store.wuzapi.disableHistory(token);
  await store.db.query(
    `INSERT INTO wa_accounts (user_id, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status)
     VALUES ($1,$2,$3,$4,'pairing')`,
    [userId, created.id || null, encryptText(config.messageEncryptionKey, token), SIGNED_WEBHOOK_PREFIX + webhookId],
  );
  return { token };
}

export async function startQrPairing(
  store: Store,
  config: AppConfig,
  userId: string,
  timing: PairingTiming = {},
): Promise<{ qr: string | null }> {
  const { token } = await ensureWuzapiUser(store, config, userId);
  await ensureConnectedSession(store, token, timing);
  const qr = await waitForQr(store, token, timing);
  await store.db.query("UPDATE wa_accounts SET status = 'pairing' WHERE user_id = $1", [userId]);
  return { qr };
}

export async function startPhonePairing(
  store: Store,
  config: AppConfig,
  userId: string,
  phoneRaw: string,
  timing: PairingTiming = {},
): Promise<{ code: string }> {
  const phone = normalizePhone(phoneRaw);
  const phoneHash = keyedHash(config.messageEncryptionKey, "phone", phone);
  const taken = await store.db.query<{ user_id: string }>(
    "SELECT user_id FROM wa_accounts WHERE phone_hash = $1 AND user_id <> $2",
    [phoneHash, userId],
  );
  if (taken.rows[0]) {
    throw new Error("Este número já está ligado a outro e-mail.");
  }
  const current = await store.getAccount(userId);
  if (current?.phone_hash && current.phone_hash !== phoneHash && current.status === "connected") {
    throw new Error("Cada e-mail pode conectar apenas um número. Desconecte e apague tudo antes de trocar.");
  }
  const { token } = await ensureWuzapiUser(store, config, userId);
  await ensureConnectedSession(store, token, timing);
  const code = formatPairingCode(await pairPhoneWithRetry(store, token, phone, timing));
  await store.db.query(
    "UPDATE wa_accounts SET phone_hash = $2, phone_enc = $3, pairing_code = $4, status = 'pairing' WHERE user_id = $1",
    [userId, phoneHash, encryptText(config.messageEncryptionKey, phone), code],
  );
  return { code };
}

export async function refreshConnection(
  store: Store,
  userId: string,
  options: { forceGroups?: boolean; forceContacts?: boolean; sync?: boolean } = {},
): Promise<{ connected: boolean; loggedIn: boolean; status: string }> {
  const account = await store.getAccount(userId);
  if (!account) return { connected: false, loggedIn: false, status: "none" };
  const token = store.accountToken(account);
  if (!historyDisabled.has(userId)) {
    // Contas criadas antes desta versão tinham history=50; desliga e não repete no mesmo processo.
    await store.wuzapi.disableHistory(token);
    // Contas pareadas antes desta versão não assinam HistorySync e, se já estão conectadas,
    // o connect() responde 409 sem atualizar os eventos. Atualiza a assinatura sem derrubar a sessão,
    // para que um novo pareamento (após desconectar) já entregue o histórico recente.
    await withWebhookLock(store, userId, () => store.wuzapi.ensureHistorySyncSubscription(token));
    historyDisabled.add(userId);
  }
  try {
    const status = await store.wuzapi.status(token);
    if (status.loggedIn) {
      await store.db.query("UPDATE wa_accounts SET status = 'connected', pairing_code = NULL WHERE user_id = $1", [userId]);
      const connectedPhone = phoneFromJid(status.jid);
      if (connectedPhone) {
        await store.setAccountPhone(userId, connectedPhone);
      }
      if (options.sync !== false) {
        await store.syncConversations(userId, {
          forceGroups: options.forceGroups ?? false,
          forceContacts: options.forceContacts ?? false,
        });
      }
      return { ...status, status: "connected" };
    }
    if (!status.connected) {
      await store.wuzapi.connect(token);
    }
    return { ...status, status: account.status };
  } catch {
    try {
      await store.wuzapi.connect(token);
    } catch {
      // reconexão será tentada de novo pelo loop
    }
    return { connected: false, loggedIn: false, status: "disconnected" };
  }
}

export async function reconnectAll(store: Store): Promise<void> {
  const result = await store.db.query<{ user_id: string }>(
    "SELECT user_id FROM wa_accounts WHERE status IN ('connected', 'pairing', 'disconnected')",
  );
  for (const row of result.rows) {
    await refreshConnection(store, row.user_id);
  }
}
