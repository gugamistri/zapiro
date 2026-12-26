import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { startPhonePairing } from "../src/pairing.js";
import { canRead } from "../src/permissions.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  server: Server;
  base: string;
}

let ctx: Ctx;

const INDIVIDUAL = "5511911111111@s.whatsapp.net";
const GROUP = "120363000000000099@g.us";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("porta inválida");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, wuz, createTranscriber(config));
  const app = createApp({ config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, server, base };
});

afterEach(async () => {
  ctx.server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

const login = (email: string) => testAuthCookie(email);
const get = async (path: string, email?: string) =>
  (await fetch(`${ctx.base}${path}`, { headers: email ? { cookie: login(email) } : {} })).text();

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  ctx.wuz.loggedIn = true;
  ctx.wuz.connected = true;
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  return user;
}

async function seedPairing(email: string, code?: string) {
  const user = await ctx.store.ensureUser(email);
  await ctx.db.query(
    "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status, pairing_code) VALUES ($1,$2,$3,$4,$5,$6,'pairing',$7)",
    [user.id, null, null, "w1", encryptText(ctx.store.config.messageEncryptionKey, "tok"), sha256Hex("sec"), code ?? null],
  );
  return user;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function oauthToken(cookie: string): Promise<string> {
  const registered = await fetch(`${ctx.base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "teste",
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await registered.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const authorize = await fetch(`${ctx.base}/oauth/authorize`, {
    method: "POST",
    headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      decision: "allow",
      query: new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: "http://localhost:9999/callback",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "xyz",
        scope: "mcp whatsapp.read whatsapp.send",
        resource: `${ctx.base}/mcp`,
      }).toString(),
    }),
    redirect: "manual",
  });
  const location = authorize.headers.get("location");
  if (!location) throw new Error(`authorize falhou ${authorize.status}`);
  const code = new URL(location).searchParams.get("code");
  const tokenResponse = await fetch(`${ctx.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: "http://localhost:9999/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${ctx.base}/mcp`,
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string };
  if (!tokens.access_token) throw new Error("token OAuth ausente");
  return tokens.access_token;
}

function parseMcp(text: string): any {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function callMcp(token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${ctx.base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return parseMcp(await response.text());
}

async function ingestGroupMessage(userId: string, text: string, jid = GROUP) {
  await ctx.store.ingestParsed(userId, {
    waId: `g-${text}`,
    chatJid: jid,
    senderJid: "5511888888888@s.whatsapp.net",
    senderName: "Participante",
    fromMe: false,
    isGroup: true,
    kind: "text",
    text,
    sentAt: new Date(),
    media: null,
  });
}

async function ingestIndividualMessage(userId: string, text: string, jid = INDIVIDUAL) {
  await ctx.store.ingestParsed(userId, {
    waId: `i-${text}`,
    chatJid: jid,
    senderJid: jid,
    senderName: "Contato",
    fromMe: false,
    isGroup: false,
    kind: "text",
    text,
    sentAt: new Date(),
    media: null,
  });
}

describe("grupos em só leitura por padrão", () => {
  it("grupo novo nasce legível e aparece em list_chats/get_messages", async () => {
    const user = await seedConnected("grupo-read@example.com");
    await ingestGroupMessage(user.id, "mensagem do grupo");

    const chat = await ctx.store.getChat(user.id, GROUP);
    expect(chat?.permission).toBe("read");

    const token = await oauthToken(login("grupo-read@example.com"));
    const listed = await callMcp(token, "list_chats", {});
    const chats = JSON.parse(listed.result.content[0].text).chats as Array<{ chat_id: string; is_group: boolean; permission: string }>;
    const group = chats.find((c) => c.chat_id === GROUP);
    expect(group).toMatchObject({ is_group: true, permission: "read" });

    const read = await callMcp(token, "get_messages", { chat_id: GROUP });
    expect(read.result.content[0].text).toContain("mensagem do grupo");
  });

  it("grupo novo bloqueia envio até permissão explícita reply", async () => {
    const user = await seedConnected("grupo-send@example.com");
    await ingestGroupMessage(user.id, "oi grupo");

    await expect(ctx.store.sendMessage(user.id, GROUP, "tentativa")).rejects.toThrow(/Ler e responder/);
    expect(ctx.wuz.sent).toHaveLength(0);

    await ctx.store.setChatPermission(user.id, GROUP, "reply");
    await ctx.store.sendMessage(user.id, GROUP, "liberado");
    expect(ctx.wuz.sent.at(-1)?.body).toBe("liberado");
  });

  it("grupo bloqueado explicitamente fica ilegível", async () => {
    const user = await seedConnected("grupo-blocked@example.com");
    await ingestGroupMessage(user.id, "segredo");
    expect(await ctx.store.readableChats(user.id)).toHaveLength(1);

    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    expect(await ctx.store.readableChats(user.id)).toHaveLength(0);
    await expect(ctx.store.listMessages(user.id, GROUP, 10, false)).rejects.toThrow(/bloqueado/i);
    expect(await ctx.store.searchMessages(user.id, "segredo", 10)).toHaveLength(0);
  });

  it("no modo allowlist, grupos e individuais se comportam igual", async () => {
    const user = await seedConnected("allowlist-parity@example.com");
    await ctx.store.setPermissionMode(user.id, "allowlist");
    await ingestIndividualMessage(user.id, "individual");
    await ingestGroupMessage(user.id, "grupo");

    const individual = await ctx.store.getChat(user.id, INDIVIDUAL);
    const group = await ctx.store.getChat(user.id, GROUP);
    expect(individual?.permission).toBe("read");
    expect(group?.permission).toBe("read");

    const readable = await ctx.store.readableChats(user.id);
    expect(readable.map((c) => c.jid).sort()).toEqual([GROUP, INDIVIDUAL].sort());
    expect((await ctx.store.listMessages(user.id, INDIVIDUAL, 10, false))[0]?.text).toBe("individual");
    expect((await ctx.store.listMessages(user.id, GROUP, 10, false))[0]?.text).toBe("grupo");

    for (const permission of ["blocked", "read", "reply"] as const) {
      expect(canRead("allowlist", { jid: GROUP, isGroup: true, permission })).toBe(
        canRead("allowlist", { jid: INDIVIDUAL, isGroup: false, permission }),
      );
    }

    await ctx.store.setChatPermission(user.id, GROUP, "blocked");
    expect((await ctx.store.readableChats(user.id)).map((c) => c.jid)).toEqual([INDIVIDUAL]);
    await ctx.store.setChatPermission(user.id, INDIVIDUAL, "blocked");
    expect(await ctx.store.readableChats(user.id)).toHaveLength(0);
  });

  it("upsert repetido preserva override explícito do grupo", async () => {
    const user = await seedConnected("grupo-upsert@example.com");
    await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Grupo" });

    for (const permission of ["reply", "blocked", "read"] as const) {
      await ctx.store.setChatPermission(user.id, GROUP, permission);
      await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Grupo" });
      await ctx.store.upsertChat(user.id, { jid: GROUP, isGroup: true, name: "Grupo renomeado" });
      expect((await ctx.store.getChat(user.id, GROUP))?.permission).toBe(permission);
    }
  });

  it("tela Conectar não renderiza o botão quebrado do WhatsApp", async () => {
    await seedPairing("conectar-sem-link@example.com", "WXYZ-9876");
    const html = await get("/?method=phone", "conectar-sem-link@example.com");
    expect(html).not.toContain("pair-open-whatsapp");
    expect(html).not.toContain("https://wa.me/");
    expect(html).not.toContain("Abrir WhatsApp");
    expect(html).toContain("Copiar código");
    expect(html).toContain("Conversas e grupos novos abrem em só leitura; você pode bloquear ou liberar o envio quando quiser.");
  });

  it("exibe os textos atualizados em Contatos, Grupos, Privacidade, Conectar e na política pública", async () => {
    await seedConnected("textos@example.com");
    const expectedNote = "Conversas e grupos começam em só leitura; você pode bloquear ou liberar o envio quando quiser.";

    const contacts = await get("/?tab=conversas", "textos@example.com");
    expect(contacts).toContain(expectedNote);

    const groups = await get("/?tab=grupos", "textos@example.com");
    expect(groups).toContain(expectedNote);
    expect(groups).toContain("Grupos: só leitura por padrão, como as conversas");
    expect(groups).not.toContain("Grupos: acesso sempre mais restrito por padrão");

    const privacyTab = await get("/?tab=privacidade", "textos@example.com");
    expect(privacyTab).toContain("Conversas e grupos novos começam em só leitura; o envio fica bloqueado até você liberar por conversa.");
    expect(privacyTab).toContain("Conversas e grupos novos em só leitura; você pode bloquear ou liberar o envio quando quiser.");
    expect(privacyTab).not.toContain("grupos novos bloqueados");

    const publicPrivacy = await get("/privacidade");
    expect(publicPrivacy).toContain("Permissões por padrão:");
    expect(publicPrivacy).toContain("conversas individuais e grupos novos começam em <em>Só leitura</em>");
    expect(publicPrivacy).not.toContain("iniciam sempre em <em>Bloqueado</em>");

    const security = await get("/seguranca");
    expect(security).toContain("<strong>Grupos novos:</strong> iniciam em <em>Só leitura</em>, como as conversas individuais.");
    expect(security).not.toContain("iniciam sempre em <em>Bloqueado</em>");
  });
});
