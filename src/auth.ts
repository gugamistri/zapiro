import type { NextFunction, Request, RequestHandler, Response } from "express";
import { clerkClient, clerkMiddleware, getAuth } from "@clerk/express";
import type { AppConfig } from "./config.js";
import type { Store, UserRow } from "./store.js";

export const TEST_AUTH_COOKIE = "wa_test_clerk";

export interface ClerkSession {
  clerkUserId: string;
  sessionId: string | null;
}

export interface AuthGateway {
  middleware: RequestHandler;
  readSession(req: Request): ClerkSession | null;
  loadVerifiedPrimaryEmail(clerkUserId: string): Promise<string | null>;
  logout(req: Request, res: Response): Promise<void>;
  publishableKey: string | null;
  frontendApi: string | null;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function safeNext(raw: unknown): string {
  const value = String(raw ?? "/").trim() || "/";
  // Navegadores removem tabulações e quebras de linha das URLs.
  if (!value.startsWith("/") || value.includes("\\") || hasControlCharacter(value)) return "/";
  const [path = ""] = value.split(/[?#]/);
  if (path.startsWith("//") || path.includes("://")) return "/";
  return value;
}

export function loginRedirectPath(next: string): string {
  return `/login?next=${encodeURIComponent(safeNext(next))}`;
}

export function signupRedirectPath(next: string): string {
  const target = safeNext(next);
  return target === "/" ? "/signup" : `/signup?next=${encodeURIComponent(target)}`;
}

export function clerkFrontendApi(publishableKey: string): string {
  const encoded = publishableKey.split("_")[2];
  if (!encoded) throw new Error("CLERK_PUBLISHABLE_KEY inválida");
  return Buffer.from(encoded, "base64").toString("utf8").replace(/\$$/, "");
}

export async function linkClerkUser(store: Store, email: string, clerkUserId: string): Promise<UserRow> {
  return store.linkClerkUser(normalizeEmail(email), clerkUserId);
}

export async function resolveAppUser(
  store: Store,
  auth: AuthGateway,
  req: Request,
): Promise<{ id: string; email: string } | null> {
  const session = auth.readSession(req);
  if (!session) return null;
  const email = await auth.loadVerifiedPrimaryEmail(session.clerkUserId);
  if (!email || !isEmail(email)) return null;
  const user = await linkClerkUser(store, email, session.clerkUserId);
  return { id: user.id, email: user.email };
}

// Cookies definidos pelo Clerk no domínio da aplicação (produção usa cookies de primeira parte).
const CLERK_COOKIE = /^(__session|__client_uat|__client|__clerk_db_jwt)(_.*)?$/;

function clearClerkCookies(req: Request, res: Response): void {
  const cookies = (req.cookies ?? {}) as Record<string, unknown>;
  for (const name of Object.keys(cookies)) {
    if (CLERK_COOKIE.test(name)) res.clearCookie(name, { path: "/" });
  }
}

export function createClerkAuth(config: AppConfig): AuthGateway {
  if (!config.clerkPublishableKey || !config.clerkSecretKey) {
    throw new Error("CLERK_PUBLISHABLE_KEY e CLERK_SECRET_KEY são obrigatórias");
  }
  const publishableKey = config.clerkPublishableKey;
  const secretKey = config.clerkSecretKey;
  return {
    publishableKey,
    frontendApi: clerkFrontendApi(publishableKey),
    middleware: clerkMiddleware({
      publishableKey,
      secretKey,
      signInUrl: "/login",
      signUpUrl: "/signup",
    }),
    readSession(req) {
      const auth = getAuth(req);
      if (!auth.userId) return null;
      return { clerkUserId: auth.userId, sessionId: auth.sessionId ?? null };
    },
    async loadVerifiedPrimaryEmail(clerkUserId) {
      const user = await clerkClient.users.getUser(clerkUserId);
      const primary = user.emailAddresses.find((item) => item.id === user.primaryEmailAddressId);
      if (!primary || primary.verification?.status !== "verified") return null;
      return normalizeEmail(primary.emailAddress);
    },
    async logout(req, res) {
      const sessionId = getAuth(req).sessionId;
      if (sessionId) {
        try {
          await clerkClient.sessions.revokeSession(sessionId);
        } catch {
          // A sessão do Clerk ainda será encerrada no navegador.
        }
      }
      // Expira os cookies do Clerk já na resposta do POST /logout, para que a sessão
      // saia do navegador mesmo se /logout/clerk não conseguir carregar ou concluir o signOut.
      clearClerkCookies(req, res);
      res.redirect("/logout/clerk");
    },
  };
}

export function createTestAuth(): AuthGateway {
  const emails = new Map<string, string>();
  return {
    publishableKey: "pk_test_dGVzdC5jbGVyay5hY2NvdW50cy5kZXYk",
    frontendApi: "test.clerk.accounts.dev",
    middleware(req: Request, _res: Response, next: NextFunction) {
      const raw = req.cookies?.[TEST_AUTH_COOKIE];
      if (typeof raw === "string" && raw.includes("@")) {
        const email = normalizeEmail(raw);
        emails.set(`user_test_${email}`, email);
      }
      next();
    },
    readSession(req) {
      const raw = req.cookies?.[TEST_AUTH_COOKIE];
      if (typeof raw !== "string" || !raw.includes("@")) return null;
      const email = normalizeEmail(raw);
      const clerkUserId = `user_test_${email}`;
      emails.set(clerkUserId, email);
      return { clerkUserId, sessionId: `sess_test_${email}` };
    },
    async loadVerifiedPrimaryEmail(clerkUserId) {
      return emails.get(clerkUserId) ?? null;
    },
    async logout(_req, res) {
      res.clearCookie(TEST_AUTH_COOKIE, { path: "/" });
      res.redirect("/");
    },
  };
}

export function createDisabledAuth(): AuthGateway {
  return {
    publishableKey: null,
    frontendApi: null,
    middleware(_req, _res, next) {
      next();
    },
    readSession() {
      return null;
    },
    async loadVerifiedPrimaryEmail() {
      return null;
    },
    async logout(_req, res) {
      res.redirect("/");
    },
  };
}

export function createAuthFromConfig(config: AppConfig, injected?: AuthGateway): AuthGateway {
  if (injected) return injected;
  if (config.clerkPublishableKey && config.clerkSecretKey) return createClerkAuth(config);
  if (config.nodeEnv === "test") return createTestAuth();
  return createDisabledAuth();
}

export function testAuthCookie(email: string): string {
  return `${TEST_AUTH_COOKIE}=${encodeURIComponent(normalizeEmail(email))}`;
}
