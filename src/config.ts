export type PermissionMode = "allowlist" | "except_blocked";
export type ChatPermission = "blocked" | "read" | "reply";
export type RetentionHours = 1 | 6 | 24 | 72 | 120 | 168;
export const RETENTION_HOUR_OPTIONS: readonly RetentionHours[] = [1, 6, 24, 72, 120, 168];

export function normalizeRetentionHours(value: unknown): RetentionHours {
  const n = Number(value);
  return (RETENTION_HOUR_OPTIONS as readonly number[]).includes(n) ? (n as RetentionHours) : 24;
}

export type TranscribeProvider = "deepgram" | "openai" | "none";

export interface AppConfig {
  nodeEnv: string;
  port: number;
  publicBaseUrl: string;
  /** URLs públicas antigas aceitas em paralelo durante a transição de domínio (ex.: https://legacy.example.com). */
  legacyPublicBaseUrls: string[];
  databaseUrl: string | null;
  /** Redis só em memória para o cache efêmero de mensagens. Sem REDIS_URL usa memória do processo (dev/testes). */
  redisUrl: string | null;
  messageEncryptionKey: Buffer;
  clerkPublishableKey: string | null;
  clerkSecretKey: string | null;
  wuzapiBaseUrl: string;
  wuzapiAdminToken: string;
  wuzapiHmacKey: string | null;
  webhookPublicUrl: string;
  transcribeProvider: TranscribeProvider;
  deepgramApiKey: string | null;
  openaiApiKey: string | null;
  openaiTranscribeModel: string;
  /** Base do Speaches, sem barra final. null se TRANSCRIBE_URL vazio. */
  transcribeUrl: string | null;
  /** Padrão Systran/faster-whisper-small. */
  transcribeModel: string;
  /** Padrão "pt". "auto" = não enviar language. */
  transcribeLanguage: string;
  /** Máximo de segundos de áudio enviados ao Whisper numa chamada. Padrão 75. */
  transcribeMaxSeconds?: number;
  retentionDefaultHours: RetentionHours;
  messageCachePerChatCap: number;
  sendWindowHours: number;
  maxRecipientsPerContent: number;
  controllerName: string;
  privacyContactEmail: string;
  /** Janela fixa por conversa do webhook de saída, em ms, contada da primeira mensagem do lote. Padrão 60000. */
  outboundWebhookDebounceMs?: number;
  /** Total de tentativas por entrega do webhook de saída. Padrão 4. */
  outboundWebhookMaxAttempts?: number;
  /** Base do backoff exponencial do webhook de saída, em ms. Padrão 1000. */
  outboundWebhookRetryBaseMs?: number;
  /** Falhas consecutivas de message.received antes de desativar. Padrão 10. */
  outboundWebhookDisableAfter?: number;
  /** Limite de envios por usuário a cada minuto. Padrão 30. */
  outboundWebhookRatePerMinute?: number;
  /** Limite de envios por usuário a cada hora. Padrão 300. */
  outboundWebhookRatePerHour?: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

function requiredInProd(name: string, value: string | undefined, nodeEnv: string): string {
  if (value && value.trim()) return value.trim();
  if (nodeEnv === "production") {
    throw new Error(`Variável obrigatória ausente: ${name}`);
  }
  return "";
}

function parseKey(raw: string | undefined, nodeEnv: string): Buffer {
  const value = raw?.trim() || (nodeEnv === "production" ? "" : "dev-only-message-key-change-me-32b");
  if (!value) throw new Error("MESSAGE_ENCRYPTION_KEY é obrigatória");
  const buf = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "utf8");
  if (buf.length !== 32) {
    throw new Error("MESSAGE_ENCRYPTION_KEY deve ter 32 bytes (texto) ou 64 caracteres hex");
  }
  return buf;
}

function optionalUrl(raw: string | undefined): string | null {
  const value = raw?.trim().replace(/\/$/, "") ?? "";
  return value.length > 0 ? value : null;
}

function parseTranscribeMaxSeconds(raw: string | undefined): number {
  const parsed = Number(raw ?? "75");
  if (!Number.isFinite(parsed) || parsed < 15) return 75;
  return Math.min(600, Math.floor(parsed));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV ?? "development";
  const publicBaseUrl = (env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
  const retentionDefaultHours = normalizeRetentionHours(env.RETENTION_DEFAULT_HOURS ?? "24");
  const cap = Number(env.MESSAGE_CACHE_PER_CHAT_CAP ?? "200");
  const messageCachePerChatCap = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : 200;
  const provider = (env.TRANSCRIBE_PROVIDER ?? "none") as TranscribeProvider;
  if (!["deepgram", "openai", "none"].includes(provider)) {
    throw new Error("TRANSCRIBE_PROVIDER deve ser deepgram, openai ou none");
  }
  return {
    nodeEnv,
    port: Number(env.PORT ?? "3000"),
    publicBaseUrl,
    legacyPublicBaseUrls: (env.LEGACY_PUBLIC_BASE_URLS ?? "")
      .split(",")
      .map((value) => value.trim().replace(/\/$/, ""))
      .filter((value) => value.length > 0 && value !== publicBaseUrl),
    databaseUrl: env.DATABASE_URL?.trim() || null,
    redisUrl: env.REDIS_URL?.trim() || null,
    messageEncryptionKey: parseKey(env.MESSAGE_ENCRYPTION_KEY, nodeEnv),
    clerkPublishableKey: env.CLERK_PUBLISHABLE_KEY?.trim() || (nodeEnv === "production" ? requiredInProd("CLERK_PUBLISHABLE_KEY", env.CLERK_PUBLISHABLE_KEY, nodeEnv) : null),
    clerkSecretKey: env.CLERK_SECRET_KEY?.trim() || (nodeEnv === "production" ? requiredInProd("CLERK_SECRET_KEY", env.CLERK_SECRET_KEY, nodeEnv) : null),
    wuzapiBaseUrl: (env.WUZAPI_BASE_URL ?? "http://localhost:8080").replace(/\/$/, ""),
    wuzapiAdminToken: env.WUZAPI_ADMIN_TOKEN?.trim() || (nodeEnv === "production" ? requiredInProd("WUZAPI_ADMIN_TOKEN", env.WUZAPI_ADMIN_TOKEN, nodeEnv) : "dev-admin-token"),
    wuzapiHmacKey: env.WUZAPI_HMAC_KEY?.trim() || null,
    webhookPublicUrl: (env.WEBHOOK_PUBLIC_URL ?? `${publicBaseUrl}/webhooks/wuzapi`).replace(/\/$/, ""),
    transcribeProvider: provider,
    deepgramApiKey: env.DEEPGRAM_API_KEY?.trim() || null,
    openaiApiKey: env.OPENAI_API_KEY?.trim() || null,
    openaiTranscribeModel: env.OPENAI_TRANSCRIBE_MODEL?.trim() || "whisper-1",
    transcribeUrl: optionalUrl(env.TRANSCRIBE_URL),
    transcribeModel: env.TRANSCRIBE_MODEL?.trim() || "Systran/faster-whisper-small",
    transcribeLanguage: env.TRANSCRIBE_LANGUAGE?.trim() || "pt",
    transcribeMaxSeconds: parseTranscribeMaxSeconds(env.TRANSCRIBE_MAX_SECONDS),
    retentionDefaultHours,
    messageCachePerChatCap,
    sendWindowHours: Number(env.SEND_WINDOW_HOURS ?? "24"),
    maxRecipientsPerContent: 5,
    controllerName: env.CONTROLLER_NAME?.trim() || "Zapiro (self-hosted)",
    privacyContactEmail: env.PRIVACY_CONTACT_EMAIL?.trim() || "privacy@example.com",
    outboundWebhookDebounceMs: parsePositiveInt(env.OUTBOUND_WEBHOOK_DEBOUNCE_MS, 60_000),
    outboundWebhookMaxAttempts: parsePositiveInt(env.OUTBOUND_WEBHOOK_MAX_ATTEMPTS, 4),
    outboundWebhookRetryBaseMs: parsePositiveInt(env.OUTBOUND_WEBHOOK_RETRY_BASE_MS, 1_000, 0),
    outboundWebhookDisableAfter: parsePositiveInt(env.OUTBOUND_WEBHOOK_DISABLE_AFTER, 10),
    outboundWebhookRatePerMinute: parsePositiveInt(env.OUTBOUND_WEBHOOK_RATE_PER_MINUTE, 30),
    outboundWebhookRatePerHour: parsePositiveInt(env.OUTBOUND_WEBHOOK_RATE_PER_HOUR, 300),
  };
}

function transcriptionHostname(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "") || null;
  } catch {
    return null;
  }
}

/** Só considera local host interno conhecido (ou nome simples sem ponto). */
export function isLocalTranscriptionUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const host = transcriptionHostname(url);
  if (!host) return false;
  if (host === "transcribe" || host === "transcribe-tinyasr" || host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  return !host.includes(".");
}

/** Host do serviço local TinyASR no Compose. */
export function isTinyAsrTranscriptionUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return transcriptionHostname(url) === "transcribe-tinyasr";
}

export function localTranscriptionEnabled(config: AppConfig): boolean {
  return isLocalTranscriptionUrl(config.transcribeUrl);
}

/** Transcrição efetivamente externa: URL configurada não interna ou provedor externo sem URL local. */
export function externalTranscriptionEnabled(config: AppConfig): boolean {
  if (localTranscriptionEnabled(config)) return false;
  return Boolean(config.transcribeUrl)
    || config.transcribeProvider === "deepgram"
    || config.transcribeProvider === "openai";
}

export function mcpResourceUrl(config: AppConfig): string {
  return `${config.publicBaseUrl}/mcp`;
}

function hostnameOfUrl(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** URL pública (atual ou legada) correspondente ao host da requisição; padrão: a URL pública atual. */
export function publicBaseUrlForHost(config: AppConfig, hostname: string | undefined | null): string {
  const host = (hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  for (const base of config.legacyPublicBaseUrls ?? []) {
    if (host && hostnameOfUrl(base) === host) return base;
  }
  return config.publicBaseUrl;
}

/** Todas as URLs públicas aceitas (atual + legadas). */
export function allPublicBaseUrls(config: AppConfig): string[] {
  return [config.publicBaseUrl, ...(config.legacyPublicBaseUrls ?? [])];
}
