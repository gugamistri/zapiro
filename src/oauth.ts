import type { Request, Response } from "express";
import type { AppConfig } from "./config.js";
import { mcpResourceUrl, publicBaseUrlForHost } from "./config.js";
import { pkceChallengeS256, randomId, randomToken, safeEqual, sha256Hex } from "./crypto.js";
import type { Store } from "./store.js";
import { loginRedirectPath, resolveAppUser, type AuthGateway } from "./auth.js";
import { baseDocument, esc, ICONS, publicFooter } from "./views/layout.js";

export const SCOPES = ["mcp", "whatsapp.read", "whatsapp.send"] as const;
export const WHATSAPP_READ_SCOPE = SCOPES[1];
export const WHATSAPP_SEND_SCOPE = SCOPES[2];

const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 200;

export function authorizationServerMetadata(config: AppConfig, baseUrl: string = config.publicBaseUrl) {
  const issuer = baseUrl;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(config: AppConfig, baseUrl: string = config.publicBaseUrl) {
  return {
    resource: baseUrl + "/mcp",
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: SCOPES,
    resource_documentation: baseUrl,
  };
}

function parseRedirects(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("redirect_uris inválidos");
  }
  return parsed as string[];
}

function validRedirectUri(uri: string): boolean {
  if (uri.length > MAX_REDIRECT_URI_LENGTH || uri.includes("#")) return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol !== "http:") return false;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

export async function registerClient(store: Store, body: Record<string, unknown>) {
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (redirectUris.length === 0) {
    throw new Error("redirect_uris é obrigatório");
  }
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    throw new Error(`redirect_uris aceita no máximo ${MAX_REDIRECT_URIS} URIs`);
  }
  for (const uri of redirectUris) {
    if (!validRedirectUri(uri)) {
      throw new Error("redirect_uri precisa ser https ou http em loopback, sem fragmento ou credenciais");
    }
  }
  const clientName = String(body.client_name ?? "Assistente de IA");
  if (clientName.length > MAX_CLIENT_NAME_LENGTH) {
    throw new Error(`client_name aceita no máximo ${MAX_CLIENT_NAME_LENGTH} caracteres`);
  }
  const method = body.token_endpoint_auth_method ?? "none";
  if (method !== "none" && method !== "client_secret_post") {
    throw new Error("token_endpoint_auth_method inválido");
  }
  const clientId = randomId();
  const secret = method === "client_secret_post" ? randomToken(24) : null;
  await store.db.query(
    `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method)
     VALUES ($1,$2,$3,$4,$5)`,
    [clientId, secret ? sha256Hex(secret) : null, clientName, JSON.stringify(redirectUris), method],
  );
  return {
    client_id: clientId,
    client_secret: secret ?? undefined,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: method,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

export async function loadClient(store: Store, clientId: string) {
  const result = await store.db.query<{
    client_id: string;
    client_secret_hash: string | null;
    redirect_uris: string;
    token_endpoint_auth_method: string;
    client_name: string | null;
  }>("SELECT * FROM oauth_clients WHERE client_id = $1", [clientId]);
  return result.rows[0] ?? null;
}

export function authorizePage(params: {
  clientName: string;
  email: string;
  query: string;
}): string {
  const body = `
    <header class="site-header">
      <div class="site-header-inner">
        <a class="brand" href="/">
          <span class="brand-mark"><img class="brand-logo-img" src="/assets/logo-128.png" width="128" height="128" alt="" decoding="async"></span>
          <span>Zapiro</span>
        </a>
      </div>
    </header>
    <main class="oauth-wrap">
      <article class="oauth-card">
        <span class="oauth-client-pill">${ICONS.bot} ${esc(params.clientName)}</span>
        <div class="oauth-heading">
          <h1 class="oauth-title">Conectar agente ao Zapiro</h1>
          <p class="oauth-account">Conta: <strong>${esc(params.email)}</strong></p>
        </div>

        <form method="post" action="/oauth/authorize" class="oauth-actions">
          <input type="hidden" name="query" value="${esc(params.query)}">
          <button name="decision" value="allow" type="submit" class="btn btn-primary">Confirmar acesso</button>
          <button name="decision" value="deny" type="submit" class="btn btn-secondary">Recusar</button>
        </form>

        <p class="oauth-note">As permissões por contato continuam valendo e você pode revogar o acesso quando quiser. O assistente também pode organizar tags das conversas e grupos, se essa opção estiver ativa no painel; tags nunca mudam permissões de acesso. <a href="/privacidade">Privacidade</a></p>
      </article>
    </main>
    ${publicFooter()}`;

  return baseDocument({
    title: "Conectar agente",
    body,
  });
}

interface AuthorizeTarget {
  client: NonNullable<Awaited<ReturnType<typeof loadClient>>>;
  redirectUri: string;
}

function invalidAuthorize(res: Response): null {
  res.status(400).type("text").send("Cliente ou redirect_uri inválido.");
  return null;
}

async function validateAuthorizeRedirect(
  store: Store,
  res: Response,
  input: { clientId: unknown; redirectUri: unknown },
): Promise<AuthorizeTarget | null> {
  if (
    typeof input.clientId !== "string" ||
    input.clientId.length === 0 ||
    typeof input.redirectUri !== "string" ||
    input.redirectUri.length === 0
  ) {
    return invalidAuthorize(res);
  }
  const client = await loadClient(store, input.clientId);
  if (!client) return invalidAuthorize(res);
  let redirects: string[];
  try {
    redirects = parseRedirects(client.redirect_uris);
  } catch {
    return invalidAuthorize(res);
  }
  if (!redirects.includes(input.redirectUri)) return invalidAuthorize(res);
  let parsed: URL;
  try {
    parsed = new URL(input.redirectUri);
  } catch {
    return invalidAuthorize(res);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return invalidAuthorize(res);
  return { client, redirectUri: input.redirectUri };
}

export async function handleAuthorizeGet(
  store: Store,
  config: AppConfig,
  auth: AuthGateway,
  req: Request,
  res: Response,
): Promise<void> {
  const target = await validateAuthorizeRedirect(store, res, {
    clientId: req.query.client_id,
    redirectUri: req.query.redirect_uri,
  });
  if (!target) return;
  const user = await resolveAppUser(store, auth, req);
  const queryString = new URLSearchParams(req.query as Record<string, string>).toString();
  if (!user) {
    res.redirect(loginRedirectPath(`/oauth/authorize?${queryString}`));
    return;
  }
  res.type("html").send(authorizePage({
    clientName: target.client.client_name || "Agente",
    email: user.email,
    query: queryString,
  }));
}

function objectBody(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

const TOKEN_STRING_FIELDS = [
  "grant_type",
  "client_id",
  "client_secret",
  "code",
  "redirect_uri",
  "code_verifier",
  "refresh_token",
] as const;

export async function handleAuthorizePost(
  store: Store,
  config: AppConfig,
  auth: AuthGateway,
  req: Request,
  res: Response,
): Promise<void> {
  const body = objectBody(req.body);
  if (!body || !isOptionalString(body.query) || !isOptionalString(body.decision)) {
    res.status(400).type("text").send("Requisição inválida.");
    return;
  }
  const query = body.query ?? "";
  const decision = body.decision;
  const params = new URLSearchParams(query);
  const target = await validateAuthorizeRedirect(store, res, {
    clientId: params.get("client_id"),
    redirectUri: params.get("redirect_uri"),
  });
  if (!target) return;
  const user = await resolveAppUser(store, auth, req);
  if (!user) {
    const next = `/oauth/authorize?${query}`;
    res.redirect(loginRedirectPath(next));
    return;
  }
  const redirectUri = target.redirectUri;
  const state = params.get("state");
  const fail = (error: string) => {
    try {
      const url = new URL(redirectUri);
      url.searchParams.set("error", error);
      if (state) url.searchParams.set("state", state);
      url.searchParams.set("iss", publicBaseUrlForHost(config, req.hostname));
      res.redirect(url.toString());
    } catch {
      res.status(400).type("text").send("redirect_uri inválido.");
    }
  };

  if (decision !== "allow") {
    fail("access_denied");
    return;
  }
  if (params.get("response_type") !== "code") {
    fail("unsupported_response_type");
    return;
  }
  if (params.get("code_challenge_method") !== "S256" || !params.get("code_challenge")) {
    fail("invalid_request");
    return;
  }
  const scopeTokens = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
  let scope: string = SCOPES.join(" ");
  if (scopeTokens.length > 0) {
    if (scopeTokens.some((token) => !SCOPES.some((allowed) => allowed === token))) {
      fail("invalid_scope");
      return;
    }
    scope = scopeTokens.join(" ");
  }
  const resourceParam = params.get("resource");
  let resource: string;
  if (resourceParam !== null) {
    let parsedResource: URL;
    try {
      parsedResource = new URL(resourceParam);
    } catch {
      fail("invalid_target");
      return;
    }
    if (
      (parsedResource.protocol !== "http:" && parsedResource.protocol !== "https:") ||
      resourceParam.includes("#")
    ) {
      fail("invalid_target");
      return;
    }
    resource = resourceParam;
  } else {
    resource = publicBaseUrlForHost(config, req.hostname) + "/mcp";
  }
  const client = target.client;
  const code = randomToken(24);
  await store.db.query(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, scope, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() + INTERVAL '10 minutes')`,
    [
      sha256Hex(code),
      client.client_id,
      user.id,
      redirectUri,
      params.get("code_challenge"),
      resource,
      scope,
    ],
  );
  try {
    const url = new URL(redirectUri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);
    url.searchParams.set("iss", publicBaseUrlForHost(config, req.hostname));
    res.redirect(url.toString());
  } catch {
    res.status(400).type("text").send("redirect_uri inválido.");
  }
}

async function issueTokens(store: Store, config: AppConfig, input: { clientId: string; userId: string; resource: string; scope: string }) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const expiresIn = 3600;
  await store.db.query(
    `INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at, refresh_expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, NOW() + INTERVAL '1 hour', NOW() + INTERVAL '30 days')`,
    [sha256Hex(access), sha256Hex(refresh), input.clientId, input.userId, input.resource, input.scope],
  );
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: expiresIn,
    refresh_token: refresh,
    scope: input.scope,
  };
}

export async function handleToken(store: Store, config: AppConfig, req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  const rawBody = objectBody(req.body);
  if (!rawBody || TOKEN_STRING_FIELDS.some((field) => !isOptionalString(rawBody[field]))) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  const body = rawBody as Record<(typeof TOKEN_STRING_FIELDS)[number], string | undefined>;
  const grant = body.grant_type;
  const client = await loadClient(store, body.client_id ?? "");
  if (!client) {
    res.status(401).json({ error: "invalid_client" });
    return;
  }
  if (client.client_secret_hash) {
    if (!body.client_secret || !safeEqual(sha256Hex(body.client_secret), client.client_secret_hash)) {
      res.status(401).json({ error: "invalid_client" });
      return;
    }
  }

  if (grant === "authorization_code") {
    const row = await store.consumeAuthorizationCode(sha256Hex(body.code ?? ""));
    if (!row || row.client_id !== client.client_id || row.redirect_uri !== body.redirect_uri) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    if (!body.code_verifier || !safeEqual(pkceChallengeS256(body.code_verifier), row.code_challenge)) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    const tokens = await issueTokens(store, config, {
      clientId: client.client_id,
      userId: row.user_id,
      resource: row.resource || mcpResourceUrl(config),
      scope: row.scope,
    });
    res.json(tokens);
    return;
  }

  if (grant === "refresh_token") {
    const row = await store.consumeRefreshToken(sha256Hex(body.refresh_token ?? ""));
    if (!row || row.client_id !== client.client_id) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    res.json(await issueTokens(store, config, {
      clientId: row.client_id,
      userId: row.user_id,
      resource: row.resource,
      scope: row.scope,
    }));
    return;
  }

  res.status(400).json({ error: "unsupported_grant_type" });
}

export async function verifyAccessToken(store: Store, config: AppConfig, token: string) {
  const result = await store.db.query<{
    client_id: string;
    user_id: string;
    resource: string;
    scope: string;
    expires_at: Date | string;
  }>(
    `SELECT client_id, user_id, resource, scope, expires_at FROM oauth_tokens
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
    [sha256Hex(token)],
  );
  const row = result.rows[0];
  if (!row) return null;
  const expected = mcpResourceUrl(config);
  // Tokens emitidos para a URL base (sem /mcp) ou para um domínio legado continuam válidos
  // e são apresentados como o recurso atual esperado pelo /mcp.
  const legacyResources = (config.legacyPublicBaseUrls ?? []).flatMap((base) => [base, base + "/mcp"]);
  const resource =
    row.resource === config.publicBaseUrl || legacyResources.includes(row.resource) ? expected : row.resource;
  return {
    token,
    clientId: row.client_id,
    scopes: row.scope.split(" ").filter(Boolean),
    expiresAt: Math.floor(new Date(row.expires_at).getTime() / 1000),
    resource: new URL(resource),
    extra: { userId: row.user_id },
  };
}
