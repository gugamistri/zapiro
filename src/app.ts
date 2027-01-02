import { composePhone, inferCountryCode, isBroadcastJid, isGroupJid, isLidJid, phoneFromJid } from "./phone.js";
import { open as openFile, unlink } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import cookieParser from "cookie-parser";
import express, { type Express, type Request, type Response } from "express";
import { getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import {
  createAuthFromConfig,
  loginRedirectPath,
  resolveAppUser,
  safeNext,
  type AuthGateway,
} from "./auth.js";
import type { AppConfig } from "./config.js";
import { allPublicBaseUrls, mcpResourceUrl, publicBaseUrlForHost } from "./config.js";
import { safeEqual, sha256Hex } from "./crypto.js";
import { unwrapWebhook } from "./events.js";
import { RateLimiter, TagWriteRateLimiter, WEBHOOK_IP_RULE, type RateLimitBucket, type RateLimitOptions, type RateLimitRule } from "./rate-limit.js";
import { createWhatsAppMcpServer } from "./mcp.js";
import {
  authorizationServerMetadata,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleToken,
  protectedResourceMetadata,
  registerClient,
  verifyAccessToken,
} from "./oauth.js";
import { refreshConnection, startPhonePairing, startQrPairing } from "./pairing.js";
import { canRead } from "./permissions.js";
import {
  OutboundWebhookDispatcher,
  OutboundWebhookPanelError,
  OUTBOUND_WEBHOOK_MESSAGES,
  type OutboundWebhookChatKind,
  type OutboundWebhookOptions,
  type OutboundWebhookPanelData,
} from "./outbound-webhook.js";
import { OutboundWebhookUrlError } from "./outbound-webhook-url.js";
import { normalizeRetentionHours, type AccountRow, type ActiveAgentRow, type ChatFilter, type ChatPageResult, type PrivacySummary, type Store } from "./store.js";
import { APP_JS_VERSION, STYLES_CSS_VERSION } from "./views/layout.js";
import { landingPage, privacyPage, securityPage, termsPage } from "./views/public.js";
import {
  avatarColorIndex,
  chatDisplayLabel,
  clerkLogoutPage,
  formatShortTime,
  initialsFromLabel,
  loginPage,
  obfuscatePhone,
  pairingPage,
  panelPage,
  permissionFromForm,
  sendMediaPage,
  signupPage,
  type ChatTagsPanelData,
  type PanelTab,
} from "./web.js";
import { disconnectAndWipe } from "./wipe.js";
import { findAccountByWebhookId, validSignatureFormat, validWebhookId, verifyWebhookSignature, webhookHmacKey } from "./webhook-auth.js";
import { WuzapiError } from "./wuzapi.js";
import { SendBlockedError } from "./send-guard.js";
import {
  isTagError,
  TagError,
  TAG_BULK_PANEL_MAX,
  TAG_ERROR_ADD_REMOVE_OVERLAP,
  TAG_ERROR_INTERNAL,
  TAG_ERROR_INVALID_DATA,
  TAG_ERROR_NO_CHATS,
  TAG_ERROR_NO_TAGS,
  TAG_ERROR_RATE_LIMIT,
  TAG_ERROR_TOO_MANY_PANEL,
  TAG_ERROR_WEBHOOK_FILTER_INVALID,
  TAG_WEBHOOK_FILTER_MAX,
} from "./tags.js";
import {
  MEDIA_PROCESS_FAILED_MESSAGE,
  MEDIA_SEND_LIMITS,
  MEDIA_WUZAPI_FAILED_MESSAGE,
  deleteMediaUploadFile,
  mediaUploadFilePath,
  normalizeSendCaption,
  sendOutgoingMedia,
  verifyMediaUploadToken,
  type MediaUploadStore,
} from "./media-send.js";

const require = createRequire(import.meta.url);

/** Timeout curto para chamadas ao WuzAPI que não podem bloquear a abertura da página. */
const STATUS_TIMEOUT_MS = 250;
const PAIRING_TIMEOUT_MS = 800;
const CHAT_SYNC_TIMEOUT_MS = 4_000;
const CHAT_SYNC_COOLDOWN_MS = 15_000;
/** Cada dependência do /health/ready tem no máximo 3s para responder. */
const READY_TIMEOUT_MS = 3_000;
const RETURN_PATH_COOKIE = "zapiro_return_to";

/** Resolve `null` se a promessa não concluir no prazo; nunca gera unhandled rejection. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

interface ReadinessCheck {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

interface ReadinessReport {
  ok: boolean;
  checks: {
    app: { ok: true };
    db: ReadinessCheck;
    redis: ReadinessCheck;
    wuzapi: ReadinessCheck;
  };
}

/** Erro interno do timeout de readiness: nunca vira mensagem pública. */
class ReadinessTimeoutError extends Error {
  override name = "TimeoutError";
}

function isTimeoutFailure(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/**
 * Executa um check de readiness com prazo curto. Qualquer falha vira apenas
 * "timeout" ou "unavailable": detalhes internos nunca chegam ao cliente.
 * Uma rejeição que chegue depois do timeout é absorvida (nunca vira
 * unhandledRejection) e o timer sempre é limpo.
 */
function runReadinessCheck(check: () => Promise<unknown>): Promise<ReadinessCheck> {
  const startedAt = Date.now();
  return new Promise<ReadinessCheck>((resolve) => {
    let settled = false;

    const failure = (error: unknown): ReadinessCheck => ({
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: isTimeoutFailure(error) ? "timeout" : "unavailable",
    });
    const finish = (result: ReadinessCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => finish(failure(new ReadinessTimeoutError())), READY_TIMEOUT_MS);
    timer.unref?.();

    try {
      check().then(
        () => finish({ ok: true, latencyMs: Date.now() - startedAt }),
        (error: unknown) => finish(failure(error)),
      );
    } catch (error) {
      finish(failure(error));
    }
  });
}

interface ChatSyncCounts {
  conversas: number;
  grupos: number;
}

interface ChatSyncOutcome {
  synced: boolean;
  phoneMasked: string | null;
  counts: ChatSyncCounts;
}

export interface AppDeps {
  config: AppConfig;
  store: Store;
  auth?: AuthGateway;
  rateLimit?: RateLimitOptions;
  mediaUploads?: MediaUploadStore;
  /** Dispatcher do webhook de saída; em produção é criado no index e parado no encerramento. */
  outboundWebhook?: OutboundWebhookDispatcher;
  /** Opções de transporte/DNS para testes quando o dispatcher não é injetado diretamente. */
  outboundWebhookOptions?: OutboundWebhookOptions;
}

class RawBodyTooLargeError extends Error {
  constructor() {
    super("corpo grande demais");
    this.name = "RawBodyTooLargeError";
  }
}

async function readRawBodyLimited(req: Request, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    throw new RawBodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > maxBytes) {
      tooLarge = true;
      buf.fill(0);
      req.pause();
      break;
    }
    chunks.push(Buffer.from(buf));
    buf.fill(0);
  }
  if (tooLarge) {
    for (const chunk of chunks) chunk.fill(0);
    throw new RawBodyTooLargeError();
  }
  return Buffer.concat(chunks, total);
}

async function writeRequestToFile(req: Request, filePath: string, maxBytes: number): Promise<number> {
  const handle = await openFile(filePath, "wx", 0o600);
  let total = 0;
  let tooLarge = false;
  let ok = false;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        buf.fill(0);
        req.pause();
        break;
      }
      await handle.write(buf);
      buf.fill(0);
    }
    if (tooLarge) throw new RawBodyTooLargeError();
    ok = true;
    return total;
  } finally {
    await handle.close().catch(() => undefined);
    if (!ok) await unlink(filePath).catch(() => undefined);
  }
}

/** Responde 413 e fecha a conexão sem drenar o resto do corpo. */
function sendBodyTooLarge(req: Request, res: Response, payload?: { error: string }): void {
  res.setHeader("Connection", "close");
  const destroyRequest = () => {
    if (!req.destroyed) req.destroy();
  };
  if (payload) res.status(413).json(payload);
  else res.status(413).end();
  if (res.writableFinished) destroyRequest();
  else res.once("finish", destroyRequest);
}

function headerOrQuery(req: Request, queryKeys: string[], headerNames: string[]): string | null {
  for (const key of queryKeys) {
    const raw = req.query[key];
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].length > 0) return raw[0];
  }
  for (const name of headerNames) {
    const raw = req.get(name);
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  return null;
}

function decodeMediaFileName(value: string | null): string | null {
  if (!value) return null;
  const clipped = value.slice(0, 300);
  try {
    return decodeURIComponent(clipped);
  } catch {
    return clipped;
  }
}

function decodeMediaText(value: string | null): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Legenda pode vir da query (já decodificada pelo Express) ou do header X-Zapiro-Caption (percent-encoded). */
function requestMediaCaption(req: Request): string | null {
  const query = req.query.caption;
  if (typeof query === "string" && query.length > 0) return query;
  if (Array.isArray(query) && typeof query[0] === "string" && query[0].length > 0) return query[0];
  const header = req.get("x-zapiro-caption");
  if (typeof header === "string" && header.length > 0) return decodeMediaText(header);
  return null;
}

function hostnameOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return hostname || null;
  } catch {
    return null;
  }
}

function allowedHosts(config: AppConfig): string[] {
  // O WuzAPI chama o webhook pela rede interna do Docker (ex.: Host: app:3000),
  // então o host de WEBHOOK_PUBLIC_URL também precisa ser aceito.
  const hosts = [
    ...allPublicBaseUrls(config).map((base) => hostnameOf(base)),
    hostnameOf(config.webhookPublicUrl),
    "localhost",
    "127.0.0.1",
  ];
  return Array.from(new Set(hosts.filter((host): host is string => Boolean(host))));
}

function hostnameFromHostHeader(host: string | undefined): string | null {
  if (!host) return null;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end > 1 ? host.slice(1, end).toLowerCase() : null;
  }
  const name = host.split(":")[0]?.toLowerCase() ?? "";
  return name || null;
}

function originOfUrl(value: string): string | null {
  try {
    const origin = new URL(value).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function bearerToken(req: Request): string | null {
  const header = req.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

// O Express, por padrão, ignora maiúsculas/minúsculas e a barra final nas rotas.
function securityPath(req: Request): string {
  const path = req.path.toLowerCase();
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

function isCsrfProtected(req: Request): boolean {
  if (req.method !== "POST") return false;
  const path = securityPath(req);
  return (
    path === "/logout" ||
    path.startsWith("/pair/") ||
    path.startsWith("/send-media/") ||
    path === "/chats/permission" ||
    path === "/api/chats/permission" ||
    path === "/api/chats/bulk-permission" ||
    path === "/api/chats/tags" ||
    path.startsWith("/settings/") ||
    path === "/agents/revoke" ||
    path === "/wipe" ||
    path === "/feedback" ||
    path === "/oauth/authorize" ||
    path === "/api/chats/sync"
  );
}

function requestPath(req: Request): string {
  return req.originalUrl || req.url || "/";
}

/**
 * Destino seguro pós-login para POSTs de ações da aba Privacidade.
 * Só usa o caminho normalizado e valores fixos do servidor; nunca lê
 * Referer, query ou campos arbitrários do POST para montar a URL.
 */
function privacyPostNextPath(req: Request): string | null {
  const path = securityPath(req);
  if (path === "/settings/outbound-webhook" || path.startsWith("/settings/outbound-webhook/")) {
    return "/?tab=privacidade&notice=outbound_session_renewed#outbound-webhook";
  }
  switch (path) {
    case "/settings/sync-history":
      return "/?tab=privacidade&notice=sync_history_session_renewed#sync-history";
    case "/settings/cache/clear":
      return "/?tab=privacidade&notice=cache_session_renewed#privacy-control";
    case "/wipe":
      return "/?tab=privacidade&notice=wipe_session_renewed#privacy-control";
    case "/settings/mode":
      return "/?tab=privacidade&notice=mode_session_renewed#privacy-mode";
    case "/settings/retention":
      return "/?tab=privacidade&notice=retention_session_renewed#privacy-retention";
    case "/feedback":
      if (req.body?.from === "panel" && req.body?.tab === "privacidade") {
        return "/?tab=privacidade&notice=feedback_session_renewed#privacy-feedback";
      }
      return null;
    case "/settings/tags":
    case "/settings/tags/update":
    case "/settings/tags/delete":
    case "/settings/tags/assistant":
      if (req.body?.tab === "grupos") {
        return "/?tab=grupos&notice=tags_session_renewed#chat-tags";
      }
      return "/?tab=conversas&notice=tags_session_renewed#chat-tags";
    default:
      return null;
  }
}

/** Log interno sem tokens, URLs ou corpos de resposta de terceiros. */
function safeErrorForLog(error: unknown): string {
  if (error instanceof WuzapiError) {
    return `WuzapiError status=${error.status} path=${error.path}`;
  }
  if (error instanceof Error) return error.name || "Error";
  return typeof error;
}

function parseTab(raw: unknown): PanelTab {
  const value = String(raw ?? "conversas");
  if (value === "grupos" || value === "agentes" || value === "privacidade") return value;
  return "conversas";
}

function tagTabFromBody(body: unknown): "conversas" | "grupos" {
  const raw = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).tab
    : undefined;
  return raw === "grupos" ? "grupos" : "conversas";
}

function parseTagIdField(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
  }
  return raw.trim();
}

function hasInvalidTagTab(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const raw = (body as Record<string, unknown>).tab;
  if (raw === undefined || raw === null || raw === "") return false;
  return raw !== "conversas" && raw !== "grupos";
}

/** Aceita apenas um único parâmetro de aviso em texto; arrays/objetos são ignorados. */
function readNoticeCode(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

/** Detecta aparelho móvel pelo User-Agent ou pelo hint Sec-CH-UA-Mobile. */
function isMobileRequest(req: Request): boolean {
  const userAgent = String(req.header("user-agent") ?? "");
  if (/Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i.test(userAgent)) return true;
  return String(req.header("sec-ch-ua-mobile") ?? "") === "?1";
}

function parseOutboundWebhookTagIds(raw: unknown, submitted: boolean): string[] | undefined {
  if (!submitted && raw === undefined) return undefined;
  if (raw === undefined) return [];
  if (typeof raw === "string") {
    const value = raw.trim();
    if (!value) throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
    return [value];
  }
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

const OUTBOUND_WEBHOOK_CHECKBOX_TRUE = new Set(["1", "on", "true"]);
const OUTBOUND_WEBHOOK_CHECKBOX_FALSE = new Set(["0", "off", "false"]);

function parseOutboundWebhookCheckbox(raw: unknown, submitted: boolean): boolean | undefined {
  if (!submitted) return undefined;
  if (raw === undefined) return false;
  if (typeof raw !== "string") throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
  if (OUTBOUND_WEBHOOK_CHECKBOX_TRUE.has(raw)) return true;
  if (OUTBOUND_WEBHOOK_CHECKBOX_FALSE.has(raw)) return false;
  throw new OutboundWebhookPanelError(TAG_ERROR_WEBHOOK_FILTER_INVALID);
}

function draftOutboundWebhookCheckbox(raw: unknown): boolean {
  return typeof raw === "string" && OUTBOUND_WEBHOOK_CHECKBOX_TRUE.has(raw);
}

export function createApp(deps: AppDeps): Express {
  const { config, store } = deps;
  const mediaUploads = deps.mediaUploads ?? store.mediaUploads;
  const auth = createAuthFromConfig(config, deps.auth);
  const outboundWebhook = deps.outboundWebhook ?? new OutboundWebhookDispatcher(store, deps.outboundWebhookOptions);
  store.setOutboundWebhookSink(outboundWebhook);
  const app = express();
  app.locals.outboundWebhook = outboundWebhook;
  app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (config.publicBaseUrl.startsWith("https://") || req.secure) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });
  const hosts = new Set(allowedHosts(config));
  app.use((req, res, next) => {
    const hostname = hostnameFromHostHeader(req.get("host"));
    if (hostname && !hosts.has(hostname)) {
      res.status(403).json({ error: "host não permitido" });
      return;
    }
    next();
  });
  const publicOrigins = new Set<string>();
  for (const base of allPublicBaseUrls(config)) {
    const origin = originOfUrl(base);
    if (origin) publicOrigins.add(origin);
  }
  const csrfAllowed = (req: Request): boolean => {
    const fetchSite = req.get("sec-fetch-site")?.toLowerCase();
    if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") return false;
    const originHeader = req.get("origin");
    const refererHeader = req.get("referer");
    if (originHeader === undefined && refererHeader === undefined) {
      return fetchSite === "same-origin";
    }
    const candidate = originOfUrl(originHeader ?? refererHeader ?? "");
    if (!candidate) return false;
    const host = req.get("host");
    const requestOrigin = host ? originOfUrl(`${req.protocol}://${host}`) : null;
    return publicOrigins.has(candidate) || (requestOrigin !== null && candidate === requestOrigin);
  };
  const limiter = new RateLimiter(deps.rateLimit);
  // Limiter dedicado e pequeno para falhas de autenticação do webhook: IPs não
  // confiáveis nunca ocupam/comparam entradas dos buckets autenticados (OAuth,
  // pareamento, MCP).
  const webhookFailureLimiter = new RateLimiter({ disabled: deps.rateLimit?.disabled }, 1_024);
  // Limite separado das escritas de tags do painel: 60 por minuto por usuário.
  const tagsPanelLimiter = new RateLimiter(deps.rateLimit, 1_024);
  // Escritas de tags via MCP (30/min e 200/h, mais 10 exclusões/h), separadas do painel.
  const tagsMcpLimiter = new TagWriteRateLimiter(deps.rateLimit);
  const routeRateLimit = (
    req: Request,
  ): { bucket: RateLimitBucket; identity: string; fallback?: RateLimitRule } | null => {
    const path = securityPath(req);
    const ip = req.ip ?? "";
    if (req.method === "POST" && path === "/oauth/register") return { bucket: "oauth_register", identity: ip };
    if (req.method === "POST" && path === "/oauth/token") return { bucket: "oauth_token", identity: ip };
    if ((req.method === "GET" || req.method === "POST") && path === "/oauth/authorize") {
      return { bucket: "oauth_authorize", identity: ip };
    }
    if (req.method === "POST" && path.startsWith("/pair/")) return { bucket: "pair", identity: ip };
    if (path === "/mcp") {
      const token = bearerToken(req);
      return { bucket: "mcp", identity: token ? sha256Hex(token) : ip };
    }
    if (req.method === "PUT" && /^\/media-upload\/[^/]+$/i.test(req.path)) {
      return { bucket: "media_upload", identity: ip };
    }
    if (req.method === "POST" && /^\/send-media\/[^/]+$/i.test(req.path)) {
      return { bucket: "media_send", identity: ip };
    }
    return null;
  };
  const captureRawBody = (req: express.Request, _res: express.Response, buf: Buffer) => {
    (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
  };
  const defaultJson = express.json({ limit: "1mb", verify: captureRawBody });
  // Somente /mcp aceita base64 inline de mídia até 5 MiB (cerca de 7 MB em JSON); o resto segue em 1mb.
  const mcpJson = express.json({ limit: "8mb", verify: captureRawBody });
  // Lotes de HistorySync trazem miniaturas em base64 e podem passar de 15mb; um 413 faria o WuzAPI reenviar o lote.
  const webhookJson = express.json({ limit: "64mb", verify: captureRawBody });
  const isRawMediaRoute = (req: Request): boolean => {
    const path = req.path;
    if (req.method === "PUT" && /^\/media-upload\/[^/]+$/i.test(path)) return true;
    if (req.method === "POST" && /^\/send-media\/[^/]+$/i.test(path)) return true;
    return false;
  };
  app.use((req, res, next) => {
    const rate = routeRateLimit(req);
    if (rate) {
      const decision = limiter.consume(rate.bucket, rate.identity, rate.fallback);
      if (!decision.allowed) {
        res.setHeader("Retry-After", String(decision.retryAfterSeconds));
        res.status(429).json({ error: "muitas requisições" });
        return;
      }
    }
    if (req.method === "POST" && securityPath(req) === "/webhooks/wuzapi") {
      const ip = req.ip ?? "";
      const reject = (status: 401 | 429, retryAfterSeconds?: number) => {
        if (retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(retryAfterSeconds));
        if (status === 429) res.status(429).json({ error: "muitas requisições" });
        else res.status(401).json({ ok: false });
        req.destroy();
      };
      // 1) IP já bloqueado: nem consulta o Postgres.
      const blocked = webhookFailureLimiter.isLimited("webhook", ip, WEBHOOK_IP_RULE);
      if (!blocked.allowed) {
        reject(429, blocked.retryAfterSeconds);
        return;
      }
      // 2) Ainda sem consumir: valida a autenticação somente depois de checar bloqueio.
      const secret = req.query.secret;
      const webhookId = req.query.account;
      const fail = () => {
        const decision = webhookFailureLimiter.consume("webhook", ip, WEBHOOK_IP_RULE);
        if (!decision.allowed) reject(429, decision.retryAfterSeconds);
        else reject(401);
      };
      const authenticated = (account: AccountRow) => {
        // 3) Só consome o bucket autenticado da conta depois de validar a autenticação.
        const decision = limiter.consume("webhook", account.user_id);
        if (!decision.allowed) {
          res.setHeader("Retry-After", String(decision.retryAfterSeconds));
          res.status(429).json({ error: "muitas requisições" });
          return false;
        }
        res.locals.webhookAccount = account;
        return true;
      };

      if (webhookId !== undefined) {
        const signature = req.header("x-hmac-signature");
        if (secret !== undefined || !validWebhookId(webhookId) || !validSignatureFormat(signature)) {
          fail();
          return;
        }
        void findAccountByWebhookId(store, webhookId).then(
          (account) => {
            if (!account) {
              fail();
              return;
            }
            webhookJson(req, res, (error?: unknown) => {
              if (error) {
                next(error);
                return;
              }
              const raw = (req as express.Request & { rawBody?: Buffer }).rawBody;
              const key = webhookHmacKey(config.messageEncryptionKey, account.user_id, webhookId);
              if (!raw || !verifyWebhookSignature(key, raw, signature)) {
                fail();
                return;
              }
              if (authenticated(account)) {
                res.locals.webhookSigned = true;
                next();
              }
            });
          },
          (error: unknown) => {
            next(error);
          },
        );
        return;
      }

      // Compatibilidade temporária: somente contas que ainda não migraram para HMAC.
      if (typeof secret !== "string" || secret.length === 0) {
        fail();
        return;
      }
      const computedHash = sha256Hex(secret);
      void store.findAccountByWebhookSecret(secret).then(
        (account) => {
          if (!account || !safeEqual(computedHash, account.webhook_secret_hash)) {
            fail();
            return;
          }
          if (authenticated(account)) webhookJson(req, res, next);
        },
        (error: unknown) => {
          next(error);
        },
      );
      return;
    }
    if (isCsrfProtected(req) && !csrfAllowed(req)) {
      res.status(403).json({ error: "origem não permitida" });
      return;
    }
    if (req.method === "POST" && securityPath(req) === "/mcp") {
      mcpJson(req, res, next);
      return;
    }
    if (isRawMediaRoute(req)) {
      next();
      return;
    }
    defaultJson(req, res, (error?: unknown) => {
      if (error) {
        if (securityPath(req) === "/api/chats/tags") {
          res.status(400).json({ error: TAG_ERROR_INVALID_DATA });
          return;
        }
        next(error);
        return;
      }
      next();
    });
  });
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false }));
  app.use(auth.middleware);
  // Assets versionados (?v=<hash>) podem ser cacheados agressivamente; sem versão,
  // o navegador/Cloudflare precisa revalidar para não servir CSS/JS antigos.
  const versionedAssetHashes = new Map<string, string>([
    ["/styles.css", STYLES_CSS_VERSION],
    ["/app.js", APP_JS_VERSION],
  ]);
  const staticWithDefaultCache = express.static("public");
  const staticVersionedAssets = express.static("public", { cacheControl: false });
  app.use((req, res, next) => {
    const currentVersion = versionedAssetHashes.get(req.path);
    if (currentVersion === undefined) {
      staticWithDefaultCache(req, res, next);
      return;
    }
    // Imutável só para o hash exato do build atual (e nunca em "dev").
    const version = req.query.v;
    const isCurrentVersion =
      currentVersion !== "dev" && typeof version === "string" && version === currentVersion;
    res.setHeader(
      "Cache-Control",
      isCurrentVersion ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate",
    );
    staticVersionedAssets(req, res, next);
  });
  app.get("/assets/clerk-pt-BR.mjs", (_req, res) => {
    const resolved = require.resolve("@clerk/localizations/pt-BR");
    res.type("text/javascript").sendFile(join(dirname(resolved), "pt-BR.mjs"));
  });

  const mcpUrl = new URL(mcpResourceUrl(config));
  const prmUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);

  // Durante a transição de domínio, o host legado (LEGACY_PUBLIC_BASE_URLS) continua
  // anunciando a si mesmo como issuer/resource, para não quebrar clientes já conectados.
  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    res.json(authorizationServerMetadata(config, publicBaseUrlForHost(config, req.hostname)));
  });
  app.get("/.well-known/oauth-protected-resource", (req, res) => {
    res.json(protectedResourceMetadata(config, publicBaseUrlForHost(config, req.hostname)));
  });
  app.get("/.well-known/oauth-protected-resource/mcp", (req, res) => {
    res.json(protectedResourceMetadata(config, publicBaseUrlForHost(config, req.hostname)));
  });

  app.post("/oauth/register", async (req, res) => {
    try {
      res.status(201).json(await registerClient(store, req.body ?? {}));
    } catch (error) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: error instanceof Error ? error.message : "inválido" });
    }
  });
  app.get("/oauth/authorize", (req, res) => void handleAuthorizeGet(store, config, auth, req, res));
  app.post("/oauth/authorize", (req, res) => void handleAuthorizePost(store, config, auth, req, res));
  app.post("/oauth/token", (req, res) => void handleToken(store, config, req, res));

  const mcpHandler = createMcpHandler((ctx) => {
    const userId = String(ctx.authInfo?.extra?.userId ?? "");
    // client_id do token OAuth: só identifica o assistente na telemetria (mcp_call_log).
    const clientId = typeof ctx.authInfo?.clientId === "string" ? ctx.authInfo.clientId : null;
    // Ícones do serverInfo na mesma origem do host acessado (atual ou legado).
    const requestUrl = ctx.requestInfo ? new URL(ctx.requestInfo.url) : null;
    const requestHost = ctx.requestInfo?.headers.get("host")?.split(":")[0] || requestUrl?.hostname;
    const scopes = ctx.authInfo?.scopes;
    return createWhatsAppMcpServer(store, userId, publicBaseUrlForHost(config, requestHost), {
      clientId,
      scopes,
      era: ctx.era,
      tagWriteLimiter: tagsMcpLimiter,
    });
  }, { maxRequestBodySize: 8 * 1024 * 1024 });
  const nodeMcp = toNodeHandler(mcpHandler, { maxRequestBodySize: 8 * 1024 * 1024 });
  const bearer = requireBearerAuth({
    verifier: {
      verifyAccessToken: async (token) => {
        const info = await verifyAccessToken(store, config, token);
        if (!info) throw new OAuthError(OAuthErrorCode.InvalidToken, "Token inválido");
        return info;
      },
    },
    requiredScopes: ["mcp"],
    resourceMetadataUrl: prmUrl,
    expectedResource: mcpUrl,
  });
  app.all("/mcp", bearer, (req, res) => void nodeMcp(req, res, req.body));

  // Liveness: rápido e sem dependências externas. O Kubernetes pode reiniciar
  // o processo apenas quando este endpoint parar de responder.
  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Readiness: confirma as dependências antes de receber tráfego. Os checks
  // rodam em paralelo e cada um tem um prazo curto e independente.
  // Single-flight: chamadas concorrentes compartilham o check em andamento para
  // não esgotar o pool do Postgres nem amplificar carga no WuzAPI.
  let inFlightReadiness: Promise<ReadinessReport> | null = null;

  async function runReadinessReport(): Promise<ReadinessReport> {
    const [db, redis, wuzapi] = await Promise.all([
      runReadinessCheck(() => store.db.query("SELECT 1")),
      runReadinessCheck(async () => {
        if (!(await store.messages.ping())) throw new Error("unavailable");
      }),
      runReadinessCheck(() => store.wuzapi.healthCheck(READY_TIMEOUT_MS)),
    ]);
    const checks = { app: { ok: true as const }, db, redis, wuzapi };
    return { ok: db.ok && redis.ok && wuzapi.ok, checks };
  }

  app.get("/health/ready", async (_req, res) => {
    let pending = inFlightReadiness;
    if (!pending) {
      pending = runReadinessReport().finally(() => {
        inFlightReadiness = null;
      });
      inFlightReadiness = pending;
    }
    const { ok, checks } = await pending;
    res.setHeader("Cache-Control", "no-store");
    res.status(ok ? 200 : 503).json({ ok, checks });
  });

  app.get("/favicon.ico", (_req, res) => res.redirect(302, "/favicon.png"));

  app.get("/privacidade", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    res.type("html").send(privacyPage(config, Boolean(user)));
  });

  app.get("/termos", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    res.type("html").send(termsPage(config, Boolean(user)));
  });

  app.get("/seguranca", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    res.type("html").send(securityPage(config, Boolean(user)));
  });

  const readReturnPath = (req: Request): string | null => {
    const raw = (req.cookies as Record<string, unknown> | undefined)?.[RETURN_PATH_COOKIE];
    if (typeof raw !== "string" || raw.length === 0) return null;
    const value = safeNext(raw);
    return value.startsWith("/send-media/") ? value : null;
  };
  const clearReturnPath = (res: Response): void => {
    res.clearCookie(RETURN_PATH_COOKIE, { path: "/" });
  };
  const returnCookieOptions = (req: Request) => ({
    httpOnly: true,
    sameSite: "lax" as const,
    secure: config.publicBaseUrl.startsWith("https://") || req.secure,
    path: "/",
    maxAge: MEDIA_SEND_LIMITS.uploadTtlSeconds * 1000,
  });

  app.get("/login", async (req, res) => {
    const hasQueryNext = req.query.next !== undefined || req.query.returnTo !== undefined;
    const next = hasQueryNext ? safeNext(req.query.next ?? req.query.returnTo) : "/";
    const returnPath = readReturnPath(req);
    const user = await resolveAppUser(store, auth, req);
    if (user) {
      if (returnPath) clearReturnPath(res);
      res.redirect(hasQueryNext ? next : (returnPath ?? "/"));
      return;
    }
    const session = auth.readSession(req);
    const notice = session ? "Confirme o e-mail principal da sua conta para continuar." : "";
    res.type("html").send(loginPage({
      next,
      publishableKey: auth.publishableKey,
      frontendApi: auth.frontendApi,
      notice,
    }));
  });

  app.get("/signup", async (req, res) => {
    const hasQueryNext = req.query.next !== undefined || req.query.returnTo !== undefined;
    const next = hasQueryNext ? safeNext(req.query.next ?? req.query.returnTo) : "/";
    const returnPath = readReturnPath(req);
    const user = await resolveAppUser(store, auth, req);
    if (user) {
      if (returnPath) clearReturnPath(res);
      res.redirect(hasQueryNext ? next : (returnPath ?? "/"));
      return;
    }
    const session = auth.readSession(req);
    const notice = session ? "Confirme o e-mail principal da sua conta para continuar." : "";
    res.type("html").send(signupPage({
      next,
      publishableKey: auth.publishableKey,
      frontendApi: auth.frontendApi,
      notice,
    }));
  });

  app.get("/logout/clerk", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!auth.publishableKey || !auth.frontendApi) {
      res.redirect("/");
      return;
    }
    res.type("html").send(clerkLogoutPage({
      publishableKey: auth.publishableKey,
      frontendApi: auth.frontendApi,
    }));
  });

  app.post("/logout", async (req, res) => {
    await auth.logout(req, res);
  });

  async function requireUser(req: Request, res: Response): Promise<{ id: string; email: string } | null> {
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      const next = req.method === "GET"
        ? requestPath(req)
        : (privacyPostNextPath(req) ?? "/");
      res.redirect(loginRedirectPath(next));
      return null;
    }
    return user;
  }

  async function sendPrivacidadePanel(
    res: Response,
    user: { id: string; email: string },
    options: {
      status?: number;
      outbound?: Partial<OutboundWebhookPanelData>;
      noticeCode?: string;
    } = {},
  ): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    const account = await store.getAccount(user.id);
    const full = await store.getUser(user.id);
    const summary = await store.getPrivacySummary(user.id, { includeMessageCache: true });
    const mcpUsage = await store.getMcpUsageSummary(user.id, 7);
    const base = await outboundWebhook.getPanelData(user.id);
    const outboundWebhookData: OutboundWebhookPanelData = { ...base, ...(options.outbound ?? {}) };
    res.status(options.status ?? 200).type("html").send(panelPage({
      config,
      email: user.email,
      phone: store.accountPhone(account),
      mode: full?.permission_mode ?? "except_blocked",
      retention: normalizeRetentionHours(full?.retention_hours ?? 24),
      chats: [],
      summary,
      agents: [],
      activeTab: "privacidade",
      selectedJid: null,
      noticeCode: options.noticeCode,
      mcpUsage,
      outboundWebhook: outboundWebhookData,
    }));
  }

  interface ChatTagPanelOptions {
    noticeCode?: string;
    error?: string | null;
    errorLinkHref?: string | null;
    errorLinkLabel?: string | null;
    form?: NonNullable<ChatTagsPanelData["form"]> | null;
  }

  async function buildChatTagsPanel(
    userId: string,
    options: ChatTagPanelOptions = {},
  ): Promise<ChatTagsPanelData> {
    const base: ChatTagsPanelData = {
      tags: [],
      assistantEnabled: true,
      activity: null,
      ...options,
    };
    try {
      const [tags, assistantEnabled, activity] = await Promise.all([
        store.listTags(userId),
        store.getAssistantTagsEnabled(userId),
        store.getAssistantTagActivity(userId),
      ]);
      const [counts, webhookTags] = await Promise.all([
        store.db.query<{ tag_id: string; n: string | number }>(
          "SELECT tag_id, COUNT(*) AS n FROM chat_tags WHERE user_id = $1 GROUP BY tag_id",
          [userId],
        ),
        store.db.query<{ tag_id: string }>(
          "SELECT tag_id FROM outbound_webhook_tags WHERE user_id = $1",
          [userId],
        ),
      ]);
      const countByTag = new Map(counts.rows.map((row) => [row.tag_id, Number(row.n ?? 0)]));
      const webhookTagIds = new Set(webhookTags.rows.map((row) => row.tag_id));
      return {
        ...base,
        tags: tags.map((tag) => ({
          id: tag.id,
          name: tag.name,
          color_key: tag.color_key,
          color_hex: tag.color_hex,
          created_by: tag.created_by,
          created_by_client_name: tag.created_by_client_name,
          updated_by: tag.updated_by,
          chat_count: countByTag.get(tag.id) ?? 0,
          used_in_webhook: webhookTagIds.has(tag.id),
        })),
        assistantEnabled,
        activity,
      };
    } catch {
      return {
        ...base,
        tags: [],
        assistantEnabled: false,
        activity: null,
        noticeCode: undefined,
        error: options.error ?? TAG_ERROR_INTERNAL,
        loadError: true,
      };
    }
  }

  async function sendChatsPanel(
    res: Response,
    user: { id: string; email: string },
    tab: "conversas" | "grupos",
    options: { status?: number; tagOptions?: ChatTagPanelOptions } = {},
  ): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    const [account, full, chatPage, summary, mcpUsage] = await Promise.all([
      store.getAccount(user.id),
      store.getUser(user.id),
      store.listChatsPage(user.id, { isGroup: tab === "grupos", limit: 40, offset: 0 }),
      store.getPrivacySummary(user.id, { includeMessageCache: false, activeAgentsCount: 0 }),
      store.getMcpUsageSummary(user.id, 7),
    ]);
    const chatTags = await buildChatTagsPanel(user.id, options.tagOptions);
    res.status(options.status ?? 200).type("html").send(panelPage({
      config,
      email: user.email,
      phone: store.accountPhone(account),
      mode: full?.permission_mode ?? "except_blocked",
      retention: normalizeRetentionHours(full?.retention_hours ?? 24),
      chats: [],
      chatPage,
      summary,
      agents: [],
      activeTab: tab,
      selectedJid: null,
      noticeCode: options.tagOptions?.noticeCode,
      mcpUsage,
      chatTags,
    }));
  }

  async function sendTagsPanelError(
    res: Response,
    user: { id: string; email: string },
    tab: "conversas" | "grupos",
    input: {
      status: number;
      error: string;
      form?: NonNullable<ChatTagsPanelData["form"]> | null;
      webhookLink?: boolean;
    },
  ): Promise<void> {
    await sendChatsPanel(res, user, tab, {
      status: input.status,
      tagOptions: {
        error: input.error,
        form: input.form ?? null,
        errorLinkHref: input.webhookLink ? "/?tab=privacidade#outbound-webhook" : null,
        errorLinkLabel: input.webhookLink ? "Abrir filtro do webhook" : null,
      },
    });
  }

  async function sendTagActionError(
    res: Response,
    user: { id: string; email: string },
    tab: "conversas" | "grupos",
    error: unknown,
    options: {
      form?: NonNullable<ChatTagsPanelData["form"]> | null;
      webhookLink?: boolean;
    } = {},
  ): Promise<void> {
    const message = isTagError(error) ? error.message : TAG_ERROR_INTERNAL;
    const status = isTagError(error) && error.status >= 500 ? 500 : 400;
    await sendTagsPanelError(res, user, tab, {
      status,
      error: message,
      form: options.form ?? null,
      webhookLink: options.webhookLink,
    });
  }

  function consumeTagsPanelLimit(res: Response, userId: string): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const decision = tagsPanelLimiter.consume("tags_panel", userId);
    if (decision.allowed) return { allowed: true };
    res.setHeader("Retry-After", String(decision.retryAfterSeconds));
    return { allowed: false, retryAfterSeconds: decision.retryAfterSeconds };
  }

  app.get("/", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.type("html").send(landingPage(config, false));
      return;
    }
    const returnPath = readReturnPath(req);
    if (returnPath) {
      clearReturnPath(res);
      res.redirect(returnPath);
      return;
    }
    const account = await store.getAccount(user.id);
    if (!account || account.status !== "connected") {
      // Protege a abertura da página de pareamento: o WuzAPI pode estar lento.
      // Status e QR começam juntos para que os dois timeouts não se somem.
      const refreshPromise = account
        ? withTimeout(refreshConnection(store, user.id), PAIRING_TIMEOUT_MS)
        : Promise.resolve(null);
      const qrPromise = account
        ? withTimeout(store.wuzapi.qr(store.accountToken(account)), PAIRING_TIMEOUT_MS).catch(() => null)
        : Promise.resolve(null);
      const refreshed = await refreshPromise;
      if (refreshed?.loggedIn) {
        res.redirect("/");
        return;
      }
      const qr = await qrPromise;
      const accountPhone = store.accountPhone(account);
      const methodParam = String(req.query.method ?? "");
      // Mobile começa no código de 8 dígitos; desktop começa no QR Code.
      // Um código recém-gerado sempre abre no modo de código, e ?method= manda.
      const activeMethod: "phone" | "qr" = methodParam === "phone" || methodParam === "qr"
        ? methodParam
        : account?.pairing_code
          ? "phone"
          : isMobileRequest(req)
            ? "phone"
            : "qr";
      res.type("html").send(pairingPage({
        email: user.email,
        noticeCode: readNoticeCode(req.query.notice),
        qr,
        code: account?.pairing_code ?? null,
        phone: accountPhone,
        countryCode: accountPhone ? inferCountryCode(accountPhone) : undefined,
        activeMethod,
        config,
      }));
      return;
    }
    let connectedPhone = store.accountPhone(account);
    if (!connectedPhone) {
      // Nunca bloqueia o painel por causa do WuzAPI: espera no máximo 250ms e,
      // se a resposta chegar depois, grava o telefone em background.
      const token = store.accountToken(account);
      const statusPromise = store.wuzapi.status(token).then(
        (status) => {
          const parsedPhone = phoneFromJid(status.jid);
          if (parsedPhone) {
            void store.setAccountPhone(user.id, parsedPhone).catch(() => undefined);
          }
          return parsedPhone;
        },
        () => null,
      );
      const racedPhone = await withTimeout(statusPromise, STATUS_TIMEOUT_MS);
      if (racedPhone) connectedPhone = racedPhone;
    }
    const full = await store.getUser(user.id);
    const activeTab = parseTab(req.query.tab);
    const noticeCode = readNoticeCode(req.query.notice);
    const selectedJid = req.query.chat
      ? await store.resolveOpaqueChatId(user.id, String(req.query.chat))
      : null;
    let summary: PrivacySummary;
    let chatPage: ChatPageResult | undefined;
    let agents: ActiveAgentRow[] = [];
    if (activeTab === "conversas" || activeTab === "grupos") {
      // Apenas a primeira página; o restante é carregado por /api/chats.
      chatPage = await store.listChatsPage(user.id, {
        isGroup: activeTab === "grupos",
        limit: 40,
        offset: 0,
      });
      summary = await store.getPrivacySummary(user.id, { includeMessageCache: false, activeAgentsCount: 0 });
      agents = [];
    } else if (activeTab === "agentes") {
      agents = await store.listActiveAgents(user.id);
      summary = await store.getPrivacySummary(user.id, {
        includeMessageCache: false,
        activeAgentsCount: agents.length,
      });
    } else {
      summary = await store.getPrivacySummary(user.id, { includeMessageCache: true });
    }
    // Popover do status do número: só metadados de uso; nunca derruba o painel.
    const mcpUsage = await store.getMcpUsageSummary(user.id, 7);
    const outboundWebhookData = activeTab === "privacidade"
      ? await outboundWebhook.getPanelData(user.id)
      : undefined;
    const chatTags = activeTab === "conversas" || activeTab === "grupos"
      ? await buildChatTagsPanel(user.id, { noticeCode })
      : undefined;
    res.type("html").send(panelPage({
      config,
      email: user.email,
      phone: connectedPhone,
      mode: full?.permission_mode ?? "except_blocked",
      retention: normalizeRetentionHours(full?.retention_hours ?? 24),
      chats: [],
      chatPage,
      summary,
      agents,
      activeTab,
      selectedJid,
      noticeCode,
      justConnected: req.query.just_connected === "1",
      mcpUsage,
      outboundWebhook: outboundWebhookData,
      chatTags,
    }));
  });

  app.put("/media-upload/:token", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const token = String(req.params.token ?? "");
      const nonce = verifyMediaUploadToken(config.messageEncryptionKey, token);
      if (!nonce) {
        res.status(404).end();
        return;
      }
      const record = await mediaUploads.getUpload(nonce);
      if (!record || record.uploaded) {
        res.status(404).end();
        return;
      }
      const contentType = String(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!contentType || contentType !== record.mime.toLowerCase()) {
        res.status(400).end();
        return;
      }
      const maxBytes = Math.min(record.size, MEDIA_SEND_LIMITS.pdfBytes);
      const declaredLength = Number(req.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        sendBodyTooLarge(req, res);
        return;
      }
      const storageId = record.storageId;
      let filePath: string;
      try {
        filePath = await mediaUploadFilePath(storageId);
      } catch {
        res.status(503).json({ error: MEDIA_PROCESS_FAILED_MESSAGE });
        return;
      }
      let written: number;
      try {
        written = await writeRequestToFile(req, filePath, maxBytes);
      } catch (error) {
        if (error instanceof RawBodyTooLargeError) {
          sendBodyTooLarge(req, res);
          return;
        }
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        res.status(code === "ENOSPC" ? 503 : 400).json({
          error: code === "ENOSPC" ? MEDIA_PROCESS_FAILED_MESSAGE : "Não foi possível receber o arquivo.",
        });
        return;
      }
      if (written !== record.size) {
        await deleteMediaUploadFile(storageId);
        res.status(400).end();
        return;
      }
      const marked = await mediaUploads.markUploadUploaded(nonce);
      if (!marked) {
        await deleteMediaUploadFile(storageId);
        res.status(404).end();
        return;
      }
      res.status(204).end();
    } catch {
      res.status(503).json({ error: MEDIA_PROCESS_FAILED_MESSAGE });
    }
  });

  app.get("/send-media/:token", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.cookie(RETURN_PATH_COOKIE, safeNext(req.path), returnCookieOptions(req));
      res.redirect("/login");
      return;
    }
    const token = String(req.params.token ?? "");
    const record = await mediaUploads.getPanelToken(token);
    if (!record) {
      res.status(404).type("html").send(sendMediaPage({ error: "Este link expirou ou já foi usado." }));
      return;
    }
    if (record.userId !== user.id) {
      res.status(403).type("html").send(sendMediaPage({ error: "Este link foi gerado para outra conta." }));
      return;
    }
    const chat = await store.getChat(user.id, record.chatJid);
    if (!chat) {
      res.status(403).type("html").send(sendMediaPage({ error: "Só é possível enviar para conversas que já existem no seu histórico." }));
      return;
    }
    if (chat.permission !== "reply") {
      res.status(403).type("html").send(sendMediaPage({ error: "Envio bloqueado: libere este chat como Ler e responder no painel." }));
      return;
    }
    const label = chatDisplayLabel({ name: chat.name, jid: chat.jid, is_group: chat.is_group });
    const masked = chat.is_group || isLidJid(chat.jid) ? null : obfuscatePhone(chat.jid);
    res.type("html").send(sendMediaPage({
      token,
      chatName: label,
      maskedPhone: masked,
      caption: record.caption,
    }));
  });

  app.post("/send-media/:token", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const token = String(req.params.token ?? "");
    const preview = await mediaUploads.getPanelToken(token);
    if (!preview) {
      res.status(404).json({ error: "Este link expirou ou já foi usado." });
      return;
    }
    if (preview.userId !== user.id) {
      res.status(403).json({ error: "Este link foi gerado para outra conta." });
      return;
    }
    const chat = await store.getChat(user.id, preview.chatJid);
    if (!chat) {
      res.status(404).json({ error: "Só é possível enviar para conversas que já existem no seu histórico." });
      return;
    }
    if (chat.permission !== "reply") {
      res.status(403).json({ error: "Envio bloqueado: libere este chat como Ler e responder no painel." });
      return;
    }
    const claim = await mediaUploads.claimPanelToken(token);
    if (!claim || claim.record.userId !== user.id) {
      res.status(404).json({ error: "Este link expirou ou já foi usado." });
      return;
    }
    const record = claim.record;
    const claimedAt = Date.now();
    let bytes: Buffer | null = null;
    let wuzapiCalled = false;
    let sentSuccessfully = false;
    try {
      bytes = await readRawBodyLimited(req, MEDIA_SEND_LIMITS.pdfBytes);
      if (bytes.length === 0) {
        res.status(400).json({ error: "Arquivo vazio." });
        return;
      }
      const captionOverride = requestMediaCaption(req);
      const caption = captionOverride !== null ? normalizeSendCaption(captionOverride) : record.caption;
      const declaredName = decodeMediaFileName(headerOrQuery(req, ["name", "filename"], ["x-zapiro-filename", "x-filename"]));
      const sent = await sendOutgoingMedia(store, user.id, {
        chatJid: record.chatJid,
        caption,
        bytes,
        declaredName,
        onWuzapiCall: () => {
          wuzapiCalled = true;
        },
      });
      sentSuccessfully = true;
      await mediaUploads.putPanelDone(token, { ...record, sentAt: Date.now() });
      res.status(200).json({ ok: true, message: "Arquivo enviado.", id: sent.id });
    } catch (error) {
      if (error instanceof RawBodyTooLargeError) {
        sendBodyTooLarge(req, res, { error: "Este arquivo passa do limite de 5 MB para imagens ou 10 MB para PDF." });
        return;
      }
      if (error instanceof SendBlockedError) {
        res.status(error.code === "unknown_chat" ? 404 : 403).json({ error: error.message });
        return;
      }
      if (error instanceof WuzapiError) {
        res.status(502).json({ error: MEDIA_WUZAPI_FAILED_MESSAGE });
        return;
      }
      res.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível enviar o arquivo." });
    } finally {
      bytes?.fill(0);
      if (!wuzapiCalled && !sentSuccessfully) {
        const remainingTtlMs = Math.max(0, claim.remainingTtlMs - (Date.now() - claimedAt));
        if (remainingTtlMs > 0) {
          await mediaUploads.restorePanelToken(token, record, remainingTtlMs).catch(() => undefined);
        }
      }
    }
  });

  app.get("/api/chats", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const tab = req.query.tab === "grupos" ? "grupos" : "conversas";
    const filterRaw = String(req.query.filter ?? "all");
    const filter: ChatFilter = filterRaw === "reply" || filterRaw === "read" || filterRaw === "blocked" ? filterRaw : "all";
    const query = String(req.query.q ?? "");
    const tagsRaw = typeof req.query.tags === "string" ? req.query.tags : "";
    const tagIds = Array.from(new Set(tagsRaw.split(",").map((value) => value.trim()).filter(Boolean)));
    const tagsMatch = req.query.tags_match === "all" ? "all" : "any";
    const limitRaw = Number(req.query.limit ?? 40);
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.trunc(limitRaw))) : 40;
    const offsetRaw = Number(req.query.offset ?? 0);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.trunc(offsetRaw)) : 0;
    const page = await store.listChatsPage(user.id, {
      isGroup: tab === "grupos",
      filter,
      query,
      tagIds,
      tagsMatch,
      limit,
      offset,
    });
    const mode = (await store.getUser(user.id))?.permission_mode ?? "except_blocked";
    // O JID (telefone) nunca chega ao navegador: só token opaco e dados mascarados.
    const items = page.items.map((chat) => {
      const label = chatDisplayLabel({ name: chat.name, jid: chat.jid, is_group: chat.is_group });
      const maskedPhone = chat.is_group || isLidJid(chat.jid) ? "" : obfuscatePhone(chat.jid);
      const showPhoneSubline = !chat.is_group && Boolean(maskedPhone) && label !== maskedPhone;
      const iso = chat.last_message_at ? new Date(chat.last_message_at).toISOString() : "";
      return {
        id: chat.opaqueId,
        label,
        maskedPhone,
        showPhoneSubline,
        initials: initialsFromLabel(label),
        colorIdx: avatarColorIndex(chat.jid),
        isGroup: chat.is_group,
        permission: chat.permission,
        readable: canRead(mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission }),
        iso,
        shortTime: formatShortTime(chat.last_message_at),
        tags: chat.tags,
      };
    });
    res.json({
      tab,
      filter,
      query,
      mode,
      total: page.total,
      hasMore: page.hasMore,
      nextOffset: page.nextOffset,
      counts: page.counts,
      items,
    });
  });

  // Estado em memória do sync de conversas: deduplica chamadas concorrentes e
  // aplica um cooldown curto para não martelar o WuzAPI. `promise` acompanha o
  // trabalho real (sem o timeout de resposta), para que um segundo sync nunca
  // comece em paralelo nem quando a resposta HTTP já expirou.
  const chatSyncState = new Map<string, { startedAt: number; promise: Promise<ChatSyncOutcome>; running: boolean }>();

  async function describeChatSync(userId: string, synced: boolean): Promise<ChatSyncOutcome> {
    let phoneMasked: string | null;
    try {
      const phone = store.accountPhone(await store.getAccount(userId));
      phoneMasked = phone ? obfuscatePhone(phone) : null;
    } catch {
      phoneMasked = null;
    }
    let counts: ChatSyncCounts;
    try {
      const [individuals, groups] = await Promise.all([
        store.getChatTabCounts(userId, false),
        store.getChatTabCounts(userId, true),
      ]);
      counts = { conversas: individuals.all, grupos: groups.all };
    } catch {
      counts = { conversas: 0, grupos: 0 };
    }
    return { synced, phoneMasked, counts };
  }

  function startChatSync(userId: string, force: boolean): {
    work: Promise<ChatSyncOutcome>;
    response: Promise<ChatSyncOutcome>;
  } {
    const refresh = (async (): Promise<boolean> => {
      try {
        const refreshed = await refreshConnection(
          store,
          userId,
          force ? { forceGroups: true, forceContacts: true } : {},
        );
        return Boolean(refreshed?.loggedIn);
      } catch {
        return false;
      }
    })();
    // O trabalho real segue até o fim (inclusive contatos/grupos); a resposta
    // HTTP usa um teto de 4s, mas o estado "running" só cai quando o trabalho
    // real termina.
    const work = refresh.then((synced) => describeChatSync(userId, synced));
    const response = withTimeout(refresh, CHAT_SYNC_TIMEOUT_MS)
      .then((synced) => describeChatSync(userId, synced ?? false));
    return { work, response };
  }

  app.post("/api/chats/sync", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const force = req.query.force === "1" || req.body?.force === true;
    const now = Date.now();
    const existing = chatSyncState.get(user.id);
    // Sem force, o cooldown reaproveita o resultado. Com force, só um sync já
    // em andamento é reaproveitado; caso contrário, dispara uma nova rodada.
    if (existing && (force ? existing.running : now - existing.startedAt < CHAT_SYNC_COOLDOWN_MS)) {
      let outcome: ChatSyncOutcome;
      try {
        outcome = await existing.promise;
      } catch {
        outcome = { synced: false, phoneMasked: null, counts: { conversas: 0, grupos: 0 } };
      }
      res.json({
        ok: true,
        synced: outcome.synced,
        cached: true,
        phoneMasked: outcome.phoneMasked,
        counts: outcome.counts,
      });
      return;
    }
    const { work, response } = startChatSync(user.id, force);
    const entry = { startedAt: now, promise: work, running: true };
    chatSyncState.set(user.id, entry);
    void work.then(
      () => { entry.running = false; },
      () => { entry.running = false; },
    );
    const outcome = await response;
    res.json({
      ok: true,
      synced: outcome.synced,
      phoneMasked: outcome.phoneMasked,
      counts: outcome.counts,
    });
  });

  app.get("/api/pairing/status", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const account = await store.getAccount(user.id);
    if (!account) {
      res.json({ status: "none", connected: false, loggedIn: false });
      return;
    }
    if (account.status === "connected") {
      res.json({ status: "connected", connected: true, loggedIn: true });
      return;
    }
    // Este endpoint é pollado a cada ~2,5s na tela de código: não pode bloquear
    // numa importação completa da agenda. O sync fica para POST /api/chats/sync,
    // que já mostra o banner de sincronização no painel.
    const refreshed = await refreshConnection(store, user.id, { sync: false });
    res.json({
      status: refreshed.status,
      connected: refreshed.connected,
      loggedIn: refreshed.loggedIn,
    });
  });

  app.post("/pair/qr", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    if (req.body.accept_risk !== "1" && req.body.accept_risk !== "on") {
      res.status(400).type("html").send(pairingPage({
        email: user.email,
        qr: null,
        code: null,
        phone: null,
        activeMethod: "qr",
        error: "Marque a caixa de aceite dos Termos, da Privacidade e dos riscos para continuar.",
        config,
      }));
      return;
    }
    try {
      await startQrPairing(store, config, user.id);
      res.redirect("/?method=qr");
    } catch (error) {
      console.error("[POST /pair/qr]", safeErrorForLog(error));
      res.status(400).type("html").send(pairingPage({
        email: user.email,
        qr: null,
        code: null,
        phone: null,
        activeMethod: "qr",
        error: error instanceof Error ? error.message : "Falha ao gerar QR",
        config,
      }));
    }
  });

  app.post("/pair/phone", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const rawPhone = String(req.body.phone ?? "");
    const countryCode = String(req.body.country_code ?? "55");
    if (req.body.accept_risk !== "1" && req.body.accept_risk !== "on") {
      res.status(400).type("html").send(pairingPage({
        email: user.email,
        qr: null,
        code: null,
        phone: null,
        phoneInput: rawPhone,
        countryCode,
        activeMethod: "phone",
        error: "Marque a caixa de aceite dos Termos, da Privacidade e dos riscos para continuar.",
        config,
      }));
      return;
    }
    try {
      await startPhonePairing(store, config, user.id, composePhone(countryCode, rawPhone));
      res.redirect("/?method=phone");
    } catch (error) {
      console.error("[POST /pair/phone]", safeErrorForLog(error));
      res.status(400).type("html").send(pairingPage({
        email: user.email,
        qr: null,
        code: null,
        phone: null,
        phoneInput: rawPhone,
        countryCode,
        activeMethod: "phone",
        error: error instanceof Error ? error.message : "Falha no pareamento",
        config,
      }));
    }
  });

  app.post("/chats/permission", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const permission = permissionFromForm(String(req.body.permission ?? ""));
    const opaque = String(req.body.chat ?? "");
    const jid = opaque ? await store.resolveOpaqueChatId(user.id, opaque) : null;
    if (permission && jid) await store.setChatPermission(user.id, jid, permission);
    const isGroup = jid?.endsWith("@g.us") ?? false;
    res.redirect(`/?tab=${isGroup ? "grupos" : "conversas"}${opaque ? `&chat=${encodeURIComponent(opaque)}` : ""}`);
  });

  app.post("/api/chats/permission", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const permission = permissionFromForm(String(req.body?.permission ?? ""));
    const opaque = String(req.body?.chat ?? "");
    if (!permission || !opaque) {
      res.status(400).json({ error: "parâmetros inválidos" });
      return;
    }
    const jid = await store.resolveOpaqueChatId(user.id, opaque);
    if (!jid) {
      res.status(404).json({ error: "conversa não encontrada" });
      return;
    }
    const ok = await store.setChatPermission(user.id, jid, permission);
    if (!ok) {
      res.status(404).json({ error: "conversa não encontrada" });
      return;
    }
    const [summary, counts] = await Promise.all([
      store.getPrivacySummary(user.id, { includeMessageCache: false }),
      store.getChatTabCounts(user.id, isGroupJid(jid)),
    ]);
    res.json({ ok: true, chat: opaque, permission, summary, counts });
  });

  app.post("/api/chats/bulk-permission", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const permission = permissionFromForm(String(req.body?.permission ?? ""));
    if (!permission) {
      res.status(400).json({ error: "Permissão inválida." });
      return;
    }
    let jids: string[] = Array.isArray(req.body?.jids)
      ? req.body.jids.map((item: unknown) => String(item)).filter(Boolean)
      : [];
    // Seleção múltipla no painel: envia tokens opacos (o JID nunca vai ao navegador).
    if (Array.isArray(req.body?.chats)) {
      const opaques = req.body.chats.slice(0, 500).map((item: unknown) => String(item));
      const resolved = await store.resolveOpaqueChatIds(user.id, opaques);
      jids = Array.from(new Set([...jids, ...resolved]));
    }
    const updated = await store.setBulkChatPermission(user.id, jids, permission);
    const tabRaw = String(req.body?.tab ?? "");
    const isGroup = tabRaw === "grupos"
      ? true
      : tabRaw === "conversas"
        ? false
        : jids.some((jid) => isGroupJid(jid));
    const [summary, counts] = await Promise.all([
      store.getPrivacySummary(user.id, { includeMessageCache: false }),
      store.getChatTabCounts(user.id, isGroup),
    ]);
    res.json({ ok: true, updated, permission, summary, counts });
  });

  app.post("/api/chats/tags", async (req, res) => {
    const user = await resolveAppUser(store, auth, req);
    if (!user) {
      res.status(401).json({ error: "não autenticado" });
      return;
    }
    const limit = consumeTagsPanelLimit(res, user.id);
    if (!limit.allowed) {
      res.status(429).json({ error: TAG_ERROR_RATE_LIMIT });
      return;
    }
    try {
      const body = req.body as unknown;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      }
      const input = body as Record<string, unknown>;
      if (Object.keys(input).some((key) => key !== "chats" && key !== "add" && key !== "remove")) {
        throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      }
      if (input.chats === undefined || input.chats === null) {
        throw new TagError("no_chats", TAG_ERROR_NO_CHATS, 400);
      }
      if (!Array.isArray(input.chats)) {
        throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      }
      const chats: string[] = [];
      const seenChats = new Set<string>();
      for (const raw of input.chats) {
        if (typeof raw !== "string" || !raw.trim()) {
          throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
        }
        const value = raw.trim();
        if (seenChats.has(value)) continue;
        seenChats.add(value);
        chats.push(value);
      }
      if (chats.length === 0) throw new TagError("no_chats", TAG_ERROR_NO_CHATS, 400);
      if (chats.length > TAG_BULK_PANEL_MAX) {
        throw new TagError("too_many_panel", TAG_ERROR_TOO_MANY_PANEL, 400);
      }

      const parseTagList = (raw: unknown): string[] => {
        if (raw === undefined) return [];
        if (!Array.isArray(raw)) throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
        const out: string[] = [];
        const seen = new Set<string>();
        for (const item of raw) {
          if (typeof item !== "string" || !item.trim()) {
            throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
          }
          const value = item.trim();
          if (seen.has(value)) continue;
          seen.add(value);
          out.push(value);
        }
        return out;
      };
      const add = parseTagList(input.add);
      const remove = parseTagList(input.remove);
      if (add.length === 0 && remove.length === 0) {
        throw new TagError("no_tags", TAG_ERROR_NO_TAGS, 400);
      }
      if (add.some((id) => remove.includes(id))) {
        throw new TagError("add_remove_overlap", TAG_ERROR_ADD_REMOVE_OVERLAP, 400);
      }

      // Uma única resolução para o lote; qualquer token inexistente/outra conta cancela tudo.
      const resolvedJids = await store.resolveOpaqueChatIds(user.id, chats);
      const chatJids = Array.from(new Set(resolvedJids.filter((jid) => !isBroadcastJid(jid))));
      if (chatJids.length !== chats.length) {
        res.status(404).json({ error: "conversa não encontrada" });
        return;
      }
      const result = await store.assignChatTags(user.id, {
        chatHashes: chatJids.map((jid) => store.jidHash(jid)),
        add,
        remove,
        origin: "user",
      });
      const tagsByHash = await store.listChatTagsDetailedByHashes(
        user.id,
        chatJids.map((jid) => store.jidHash(jid)),
      );
      res.json({
        ok: true,
        updated: result.updated,
        unchanged: result.unchanged,
        addedLinks: result.addedLinks,
        removedLinks: result.removedLinks,
        message: `Tags atualizadas em ${result.updated} conversa(s).`,
        chats: chatJids.map((jid) => ({
          id: store.opaqueChatId(jid),
          tags: tagsByHash.get(store.jidHash(jid)) ?? [],
        })),
      });
    } catch (error) {
      if (error instanceof TagError) {
        if (error.code === "chat_invalid") {
          res.status(404).json({ error: "conversa não encontrada" });
          return;
        }
        res.status(error.status >= 500 ? 500 : 400).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: TAG_ERROR_INTERNAL });
    }
  });

  app.post("/settings/mode", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const mode = req.body.mode === "except_blocked" ? "except_blocked" : "allowlist";
    await store.setPermissionMode(user.id, mode);
    res.redirect("/?tab=privacidade&notice=mode_updated#privacy-mode");
  });

  app.post("/settings/retention", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const raw = String(req.body.hours ?? req.body.days ?? "");
    await store.setRetention(user.id, normalizeRetentionHours(raw));
    res.redirect("/?tab=privacidade&notice=retention_updated#privacy-retention");
  });

  app.post("/settings/sync-history", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    let notice: string;
    try {
      const result = await store.requestRecentHistorySync(user.id);
      if (result.status === "disconnected") notice = "sync_history_disconnected";
      else if (result.status === "no_anchor") notice = "sync_history_no_anchor";
      else notice = result.requested > 0 ? `sync_history_requested_${result.requested}` : "sync_history_failed";
    } catch {
      notice = "sync_history_failed";
    }
    res.redirect(`/?tab=privacidade&notice=${notice}#sync-history`);
  });

  app.post("/settings/tags", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const tab = tagTabFromBody(req.body);
    const limit = consumeTagsPanelLimit(res, user.id);
    if (!limit.allowed) {
      await sendTagsPanelError(res, user, tab, { status: 429, error: TAG_ERROR_RATE_LIMIT });
      return;
    }
    if (hasInvalidTagTab(req.body)) {
      await sendTagsPanelError(res, user, tab, { status: 400, error: TAG_ERROR_INVALID_DATA });
      return;
    }
    const rawName: unknown = req.body?.name;
    const rawColor: unknown = req.body?.color;
    try {
      await store.createTag(user.id, { name: rawName, color: rawColor, origin: "user" });
      res.redirect(`/?tab=${tab}&notice=tag_created#chat-tags`);
    } catch (error) {
      await sendTagActionError(res, user, tab, error, {
        form: {
          mode: "create",
          tagId: null,
          name: typeof rawName === "string" ? rawName : "",
          color: typeof rawColor === "string" ? rawColor : "",
        },
      });
    }
  });

  app.post("/settings/tags/update", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const tab = tagTabFromBody(req.body);
    const limit = consumeTagsPanelLimit(res, user.id);
    if (!limit.allowed) {
      await sendTagsPanelError(res, user, tab, { status: 429, error: TAG_ERROR_RATE_LIMIT });
      return;
    }
    if (hasInvalidTagTab(req.body)) {
      await sendTagsPanelError(res, user, tab, { status: 400, error: TAG_ERROR_INVALID_DATA });
      return;
    }
    const rawTagId: unknown = req.body?.tag_id;
    const rawName: unknown = req.body?.name;
    const rawColor: unknown = req.body?.color;
    const form = {
      mode: "edit" as const,
      tagId: typeof rawTagId === "string" ? rawTagId.trim() : "",
      name: typeof rawName === "string" ? rawName : "",
      color: typeof rawColor === "string" ? rawColor : "",
    };
    try {
      const tagId = parseTagIdField(rawTagId);
      await store.updateTag(user.id, { tagId, name: rawName, color: rawColor, origin: "user" });
      res.redirect(`/?tab=${tab}&notice=tag_updated#chat-tags`);
    } catch (error) {
      await sendTagActionError(res, user, tab, error, { form });
    }
  });

  app.post("/settings/tags/delete", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const tab = tagTabFromBody(req.body);
    const limit = consumeTagsPanelLimit(res, user.id);
    if (!limit.allowed) {
      await sendTagsPanelError(res, user, tab, { status: 429, error: TAG_ERROR_RATE_LIMIT });
      return;
    }
    if (hasInvalidTagTab(req.body)) {
      await sendTagsPanelError(res, user, tab, { status: 400, error: TAG_ERROR_INVALID_DATA });
      return;
    }
    const rawTagId: unknown = req.body?.tag_id;
    try {
      const tagId = parseTagIdField(rawTagId);
      await store.deleteTag(user.id, { tagId });
      res.redirect(`/?tab=${tab}&notice=tag_deleted#chat-tags`);
    } catch (error) {
      await sendTagActionError(res, user, tab, error, {
        webhookLink: isTagError(error) && error.code === "webhook_filter_delete",
      });
    }
  });

  app.post("/settings/tags/assistant", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const tab = tagTabFromBody(req.body);
    const limit = consumeTagsPanelLimit(res, user.id);
    if (!limit.allowed) {
      await sendTagsPanelError(res, user, tab, { status: 429, error: TAG_ERROR_RATE_LIMIT });
      return;
    }
    if (hasInvalidTagTab(req.body)) {
      await sendTagsPanelError(res, user, tab, { status: 400, error: TAG_ERROR_INVALID_DATA });
      return;
    }
    const rawEnabled: unknown = req.body?.assistant_tags_enabled;
    try {
      if (rawEnabled !== "enabled" && rawEnabled !== "disabled") {
        throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
      }
      await store.setAssistantTagsEnabled(user.id, rawEnabled === "enabled");
      res.redirect(`/?tab=${tab}&notice=tags_assistant_updated#chat-tags`);
    } catch (error) {
      await sendTagActionError(res, user, tab, error);
    }
  });

  app.post("/settings/outbound-webhook", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const rawUrl = String(req.body?.url ?? "");
    const chatScope = String(req.body?.chat_scope ?? "allowed") === "reply" ? "reply" : "allowed";
    const mentionsRaw = req.body?.mentions_only;
    const mentionsOnly = mentionsRaw === "1" || mentionsRaw === "on" || mentionsRaw === "true";
    const rawChatKind: unknown = req.body?.chat_kind;
    let chatKind: OutboundWebhookChatKind | undefined;
    let chatKindError: string | null = null;
    if (rawChatKind !== undefined && rawChatKind !== null) {
      if (typeof rawChatKind !== "string") {
        chatKindError = "O tipo de conversa do webhook é inválido.";
      } else if (rawChatKind.trim() === "") {
        chatKindError = "Escolha o tipo de conversa do webhook.";
      } else if (rawChatKind === "all" || rawChatKind === "contacts" || rawChatKind === "groups") {
        chatKind = rawChatKind;
      } else {
        chatKindError = "O tipo de conversa do webhook é inválido.";
      }
    }

    const rawTagIds: unknown = req.body?.tag_ids;
    const tagFilterSubmitted = req.body?.tag_filter_submitted === "1";
    let tagIds: string[] | undefined;
    let tagIdsError: string | null = null;
    try {
      tagIds = parseOutboundWebhookTagIds(rawTagIds, tagFilterSubmitted);
    } catch (error) {
      tagIdsError = error instanceof OutboundWebhookPanelError ? error.message : TAG_ERROR_WEBHOOK_FILTER_INVALID;
    }

    const rawIncludeTagNames: unknown = req.body?.include_tag_names;
    const rawAllowAssistantTagChanges: unknown = req.body?.allow_assistant_tag_changes;
    const tagOptionsMarker = req.body?.tag_options_submitted === "1";
    const includeTagNamesSubmitted = tagOptionsMarker || rawIncludeTagNames !== undefined;
    const allowAssistantTagChangesSubmitted = tagOptionsMarker || rawAllowAssistantTagChanges !== undefined;
    let includeTagNames: boolean | undefined;
    let allowAssistantTagChanges: boolean | undefined;
    let tagOptionsError: string | null = null;
    try {
      includeTagNames = parseOutboundWebhookCheckbox(rawIncludeTagNames, includeTagNamesSubmitted);
      allowAssistantTagChanges = parseOutboundWebhookCheckbox(
        rawAllowAssistantTagChanges,
        allowAssistantTagChangesSubmitted,
      );
    } catch (error) {
      tagOptionsError = error instanceof OutboundWebhookPanelError ? error.message : TAG_ERROR_WEBHOOK_FILTER_INVALID;
    }

    const safeDraftTagIds = async (): Promise<string[] | null> => {
      const candidates: string[] = [];
      const seen = new Set<string>();
      const add = (value: string): void => {
        const trimmed = value.trim();
        if (!trimmed || seen.has(trimmed)) return;
        seen.add(trimmed);
        candidates.push(trimmed);
      };
      if (typeof rawTagIds === "string") add(rawTagIds);
      else if (Array.isArray(rawTagIds)) {
        for (const item of rawTagIds) {
          if (typeof item === "string") add(item);
        }
      }
      try {
        const tags = await store.listTags(user.id);
        const allowed = new Set(tags.map((tag) => tag.id));
        return candidates.filter((id) => allowed.has(id));
      } catch {
        return null;
      }
    };

    const sendSaveError = async (
      message: string,
      options: { chatKindDraft?: OutboundWebhookChatKind } = {},
    ): Promise<void> => {
      const outbound: Partial<OutboundWebhookPanelData> = {
        error: message,
        draftUrl: rawUrl,
        draftChatScope: chatScope,
        ...(options.chatKindDraft ? { draftChatKind: options.chatKindDraft } : {}),
        draftMentionsOnly: mentionsOnly,
      };
      if (tagIds !== undefined || tagFilterSubmitted || rawTagIds !== undefined) {
        const draftTagIds = await safeDraftTagIds();
        if (draftTagIds === null) {
          outbound.tagOptionsError = OUTBOUND_WEBHOOK_MESSAGES.tagsLoadError;
        } else {
          outbound.draftTagIds = draftTagIds;
        }
      }
      if (includeTagNamesSubmitted) {
        outbound.draftIncludeTagNames = draftOutboundWebhookCheckbox(rawIncludeTagNames);
      }
      if (allowAssistantTagChangesSubmitted) {
        outbound.draftAllowAssistantTagChanges = draftOutboundWebhookCheckbox(rawAllowAssistantTagChanges);
      }
      await sendPrivacidadePanel(res, user, {
        status: 400,
        outbound,
      });
    };

    if (chatKindError) {
      await sendSaveError(chatKindError, { chatKindDraft: chatKind });
      return;
    }
    if (tagIdsError) {
      await sendSaveError(tagIdsError, { chatKindDraft: chatKind });
      return;
    }
    if (tagOptionsError) {
      await sendSaveError(tagOptionsError, { chatKindDraft: chatKind });
      return;
    }
    try {
      const result = await outboundWebhook.saveWebhook(user.id, {
        url: rawUrl,
        chatScope,
        mentionsOnly,
        ...(chatKind ? { chatKind } : {}),
        ...(tagIds !== undefined ? { tagIds } : {}),
        ...(includeTagNames !== undefined ? { includeTagNames } : {}),
        ...(allowAssistantTagChanges !== undefined ? { allowAssistantTagChanges } : {}),
      });
      if (result.created && result.secret) {
        await sendPrivacidadePanel(res, user, {
          noticeCode: "outbound_saved",
          outbound: {
            revealedSecret: result.secret,
            draftUrl: rawUrl.trim(),
            draftChatScope: chatScope,
            ...(chatKind ? { draftChatKind: chatKind } : {}),
            draftMentionsOnly: mentionsOnly,
            ...(tagIds !== undefined ? { draftTagIds: tagIds } : {}),
            ...(includeTagNames !== undefined ? { draftIncludeTagNames: includeTagNames } : {}),
            ...(allowAssistantTagChanges !== undefined ? { draftAllowAssistantTagChanges: allowAssistantTagChanges } : {}),
          },
        });
      } else {
        res.redirect("/?tab=privacidade&notice=outbound_saved#outbound-webhook");
      }
    } catch (error) {
      const message = error instanceof OutboundWebhookUrlError || error instanceof OutboundWebhookPanelError
        ? error.message
        : "Não foi possível salvar o webhook de saída agora. Tente novamente em instantes.";
      await sendSaveError(message, { chatKindDraft: chatKind });
    }
  });

  app.post("/settings/outbound-webhook/enabled", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const raw = String(req.body?.enabled ?? "");
    const enabled = raw === "1" || raw === "on" || raw === "true";
    const updated = await outboundWebhook.setEnabled(user.id, enabled);
    if (!updated) {
      await sendPrivacidadePanel(res, user, {
        status: 400,
        outbound: { error: OUTBOUND_WEBHOOK_MESSAGES.noWebhookToToggle },
      });
      return;
    }
    res.redirect(`/?tab=privacidade&notice=${enabled ? "outbound_enabled" : "outbound_disabled"}#outbound-webhook`);
  });

  app.post("/settings/outbound-webhook/rotate", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    try {
      const secret = await outboundWebhook.rotateSecret(user.id);
      await sendPrivacidadePanel(res, user, {
        noticeCode: "outbound_rotated",
        outbound: { revealedSecret: secret },
      });
    } catch (error) {
      const message = error instanceof OutboundWebhookPanelError
        ? error.message
        : "Não foi possível rotacionar o segredo do webhook agora. Tente novamente em instantes.";
      await sendPrivacidadePanel(res, user, {
        status: 400,
        outbound: { error: message },
      });
    }
  });

  app.post("/settings/outbound-webhook/test", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    try {
      const result = await outboundWebhook.sendTest(user.id);
      if (result.preconditionError) {
        await sendPrivacidadePanel(res, user, {
          status: 400,
          outbound: { error: result.preconditionError },
        });
        return;
      }
      if (!result.ok) {
        await sendPrivacidadePanel(res, user, {
          outbound: { error: result.errorSummary ?? OUTBOUND_WEBHOOK_MESSAGES.connect },
        });
        return;
      }
      res.redirect("/?tab=privacidade&notice=outbound_test_sent#outbound-webhook");
    } catch {
      await sendPrivacidadePanel(res, user, {
        outbound: { error: OUTBOUND_WEBHOOK_MESSAGES.connect },
      });
    }
  });

  app.post("/settings/outbound-webhook/reactivate", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const reactivated = await outboundWebhook.reactivate(user.id);
    if (!reactivated) {
      await sendPrivacidadePanel(res, user, {
        status: 400,
        outbound: { error: OUTBOUND_WEBHOOK_MESSAGES.noWebhookToReactivate },
      });
      return;
    }
    res.redirect("/?tab=privacidade&notice=outbound_reactivated#outbound-webhook");
  });

  app.post("/settings/outbound-webhook/delete", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const deleted = await outboundWebhook.deleteWebhook(user.id);
    if (!deleted) {
      await sendPrivacidadePanel(res, user, {
        status: 400,
        outbound: { error: OUTBOUND_WEBHOOK_MESSAGES.noWebhookToDelete },
      });
      return;
    }
    res.redirect("/?tab=privacidade&notice=outbound_deleted#outbound-webhook");
  });

  app.post("/settings/cache/clear", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    await store.clearMessageCache(user.id);
    res.redirect("/?tab=privacidade&notice=cache_cleared#privacy-control");
  });

  // Configurações gerais de permissão (bloquear todos, todos em leitura, ...).
  app.post("/settings/chats-bulk", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const scopeRaw = String(req.body.scope ?? "all");
    const scope = scopeRaw === "groups" || scopeRaw === "individuals" ? scopeRaw : "all";
    const permission = String(req.body.permission ?? "") === "read" ? "read" : "blocked";
    const updated = await store.setAllChatPermissions(user.id, scope, permission);
    const tab = scope === "groups" ? "grupos" : "conversas";
    res.redirect(`/?tab=${tab}&notice=bulk_${permission}_${updated}`);
  });

  app.post("/agents/revoke", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const clientId = String(req.body.client_id ?? "");
    if (clientId) await store.revokeAgent(user.id, clientId);
    res.redirect("/?tab=agentes&notice=agent_revoked");
  });

  app.post("/feedback", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const from = req.body?.from === "pairing" ? "pairing" : "panel";
    const rawTab = typeof req.body?.tab === "string" ? req.body.tab : "";
    const panelTab = rawTab ? parseTab(rawTab) : null;
    const back = (notice: string) => {
      if (from === "pairing") return `/?notice=${notice}#feedback-text-pairing`;
      if (!panelTab) return `/?notice=${notice}`;
      return `/?tab=${panelTab}&notice=${notice}`;
    };
    let notice: string;
    try {
      const result = await store.submitFeedback({ userId: user.id, text: req.body?.text, source: "panel" });
      notice = result.ok ? "feedback_sent" : `feedback_${result.code}`;
    } catch {
      notice = "feedback_failed";
    }
    res.redirect(back(notice));
  });

  app.post("/wipe", async (req, res) => {
    const user = await requireUser(req, res);
    if (!user) return;
    await disconnectAndWipe(store, user.id);
    res.redirect("/?notice=wiped");
  });

  app.post("/webhooks/wuzapi", async (req, res) => {
    const account = res.locals.webhookAccount as AccountRow | undefined;
    if (!account) {
      res.status(401).json({ ok: false });
      return;
    }
    if (res.locals.webhookSigned !== true) {
      // Uma requisição legada pode ter começado antes de a migração concluir.
      const current = await store.getAccount(account.user_id);
      if (!current || !safeEqual(current.webhook_secret_hash, account.webhook_secret_hash)) {
        res.status(401).json({ ok: false });
        return;
      }
    }
    if (res.locals.webhookSigned !== true && config.wuzapiHmacKey) {
      const signature = String(req.header("x-hmac-signature") ?? "");
      const raw = (req as express.Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
      const expected = createHmac("sha256", config.wuzapiHmacKey).update(raw).digest("hex");
      const a = Buffer.from(signature);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        res.status(401).json({ ok: false });
        return;
      }
    }
    const unwrapped = unwrapWebhook(req.body);
    if (unwrapped?.type === "Message" || unwrapped?.type === "PollVote" || unwrapped?.type === "Pollvote") {
      await store.ingestWebhookEvent(account.user_id, unwrapped.event);
    }
    if (unwrapped?.type === "UndecryptableMessage") {
      await store.ingestUndecryptableEvent(account.user_id, unwrapped.event);
    }
    if (unwrapped?.type === "HistorySync") {
      // Responde 200 na hora e importa em segundo plano: lotes grandes podem passar dos 30s de timeout
      // do WuzAPI, que então reenviaria o lote enquanto a importação anterior ainda roda.
      const userId = account.user_id;
      const event = unwrapped.event;
      res.json({ ok: true });
      void store.ingestHistorySyncEvent(userId, event).catch(() => undefined);
      return;
    }
    if (unwrapped?.type === "PushName") {
      await store.ingestPushNameEvent(account.user_id, unwrapped.event);
    }
    if (unwrapped?.type === "LoggedOut" || unwrapped?.type === "Disconnected") {
      await store.db.query("UPDATE wa_accounts SET status = 'disconnected' WHERE user_id = $1", [account.user_id]);
    }
    if (unwrapped?.type === "Connected") {
      await store.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [account.user_id]);
    }
    res.json({ ok: true });
  });

  return app;
}
