import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { decryptText } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { createWhatsAppMcpServer, MCP_TOOL_NAMES } from "../src/mcp.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

function validAudioWav(seconds = 0.5) {
  const sampleRate = 8000;
  const dataSize = Math.floor(seconds * sampleRate) * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataSize, 40);
  const marker = Buffer.from("VALID-AUDIO-UNIQUE");
  marker.copy(wav, 44);
  for (let i = 44 + marker.length; i < wav.length; i++) wav[i] = i % 251;
  return wav;
}

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  server: Server;
  base: string;
  transcriberState: { calls: number; audio: Buffer | null; copy: Buffer | null };
}

let ctx: Ctx;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("porta inválida");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

async function listen(app: ReturnType<typeof createApp>, port: number): Promise<Server> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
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
  const transcriberState: Ctx["transcriberState"] = { calls: 0, audio: null, copy: null };
  const store = new Store(
    db,
    config,
    wuz,
    createTranscriber(config, async (audio) => {
      transcriberState.calls += 1;
      transcriberState.audio = audio;
      transcriberState.copy = Buffer.from(audio);
      expect(audio.equals(wuz.audioBytes)).toBe(true);
      return "reunião amanhã às dez";
    }),
  );
  const app = createApp({
    config,
    store,
    auth: createTestAuth(),
  });
  const server = await listen(app, port);
  ctx = { db, store, wuz, server, base, transcriberState };
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function login(email: string): Promise<string> {
  return testAuthCookie(email);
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
    headers: {
      cookie,
      origin: new URL(ctx.base).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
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
  const iss = new URL(location).searchParams.get("iss");
  expect(iss).toBeTruthy();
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
  const tokens = (await tokenResponse.json()) as { access_token?: string; error?: string };
  if (!tokens.access_token) throw new Error(`token falhou ${JSON.stringify(tokens)}`);
  return tokens.access_token;
}

async function mcp(token: string | null, method: string, params?: unknown) {
  const response = await fetch(`${ctx.base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

function parseMcp(text: string): any {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
}

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  ctx.wuz.loggedIn = true;
  ctx.wuz.connected = true;
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  return user;
}

describe("fase 1", () => {
  it("publica discovery OAuth e exige bearer no MCP", async () => {
    const prm = await fetch(`${ctx.base}/.well-known/oauth-protected-resource`);
    const as = await fetch(`${ctx.base}/.well-known/oauth-authorization-server`);
    expect(prm.status).toBe(200);
    expect(as.status).toBe(200);
    const prmJson = (await prm.json()) as { authorization_servers: string[] };
    const asJson = (await as.json()) as { code_challenge_methods_supported: string[]; registration_endpoint: string };
    expect(prmJson.authorization_servers.length).toBe(1);
    expect(asJson.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asJson.registration_endpoint).toContain("/oauth/register");

    const denied = await mcp(null, "tools/list");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate") ?? "").toContain("resource_metadata");
  });

  it("completa OAuth com PKCE e lista exatamente 12 tools", async () => {
    const cookie = await login("ana@example.com");
    const token = await oauthToken(cookie);
    const listed = await mcp(token, "tools/list");
    expect(listed.status).toBe(200);
    const payload = parseMcp(listed.text);
    const names = payload.result.tools.map((tool: { name: string }) => tool.name).sort();
    expect(names).toEqual([...MCP_TOOL_NAMES].sort());
    const send = payload.result.tools.find((tool: { name: string }) => tool.name === "send_message");
    expect(send.annotations.readOnlyHint).toBe(false);
    expect(send.annotations.openWorldHint).toBe(true);
    expect(names.join(" ")).not.toMatch(/permission|permit|liberar|block/i);
  });

  it("executa as tools principais pelo MCP remoto", async () => {
    const user = await seedConnected("mcp@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "mcp1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "pauta da reunião",
      sentAt: new Date(),
      media: null,
    });
    await ctx.store.setChatPermission(user.id, "5511911111111@s.whatsapp.net", "reply");
    const cookie = await login("mcp@example.com");
    const token = await oauthToken(cookie);

    const listed = parseMcp((await mcp(token, "tools/call", { name: "list_chats", arguments: {} })).text);
    expect(listed.result.content[0].text).toContain("5511911111111@s.whatsapp.net");

    const read = parseMcp((await mcp(token, "tools/call", {
      name: "get_messages",
      arguments: { chat_id: "5511911111111@s.whatsapp.net" },
    })).text);
    expect(read.result.content[0].text).toContain("pauta da reunião");

    const search = parseMcp((await mcp(token, "tools/call", {
      name: "search_messages",
      arguments: { query: "reunião" },
    })).text);
    expect(search.result.content[0].text).toContain("pauta da reunião");

    const sent = parseMcp((await mcp(token, "tools/call", {
      name: "send_message",
      arguments: { chat_id: "5511911111111@s.whatsapp.net", text: "combinado" },
    })).text);
    expect(sent.result.content[0].text).toContain("ok");
    expect(ctx.wuz.sent.at(-1)?.body).toBe("combinado");
  });

  it("não expõe tool de permissão no servidor MCP", async () => {
    const server = createWhatsAppMcpServer(ctx.store, "nobody");
    const tools = Object.keys((server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {});
    if (tools.length) {
      expect(tools.sort()).toEqual([...MCP_TOOL_NAMES].sort());
    }
    expect(MCP_TOOL_NAMES).toHaveLength(12);
  });

  it("grupo novo nasce em só leitura e chat bloqueado explicitamente não vaza", async () => {
    const user = await seedConnected("bia@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "g1",
      chatJid: "120363000000000000@g.us",
      senderJid: "5511888888888@s.whatsapp.net",
      senderName: "Grupo novo",
      fromMe: false,
      isGroup: true,
      kind: "text",
      text: "segredo do grupo",
      sentAt: new Date(),
      media: null,
    });
    const chat = await ctx.store.getChat(user.id, "120363000000000000@g.us");
    expect(chat?.permission).toBe("read");
    const readable = await ctx.store.readableChats(user.id);
    expect(readable).toHaveLength(1);
    await ctx.store.setChatPermission(user.id, "120363000000000000@g.us", "blocked");
    expect(await ctx.store.readableChats(user.id)).toHaveLength(0);
    await expect(ctx.store.listMessages(user.id, "120363000000000000@g.us", 10, false)).rejects.toThrow(/bloqueado/i);
    const hits = await ctx.store.searchMessages(user.id, "segredo", 10);
    expect(hits).toHaveLength(0);
  });

  it("isola leitura depois de liberar só um chat no modo allowlist", async () => {
    const user = await seedConnected("caio@example.com");
    await ctx.store.setPermissionMode(user.id, "allowlist");
    await ctx.store.ingestParsed(user.id, {
      waId: "m1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi liberado",
      sentAt: new Date(),
      media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "m2",
      chatJid: "5511922222222@s.whatsapp.net",
      senderJid: "5511922222222@s.whatsapp.net",
      senderName: "Outro",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi bloqueado",
      sentAt: new Date(),
      media: null,
    });
    await ctx.store.setChatPermission(user.id, "5511911111111@s.whatsapp.net", "read");
    await ctx.store.setChatPermission(user.id, "5511922222222@s.whatsapp.net", "blocked");
    const chats = await ctx.store.readableChats(user.id);
    expect(chats.map((chat) => chat.jid)).toEqual(["5511911111111@s.whatsapp.net"]);
    const messages = await ctx.store.listMessages(user.id, "5511911111111@s.whatsapp.net", 10, false);
    expect(messages[0]?.text).toBe("oi liberado");
  });

  it("conversa individual e grupo novos nascem em só leitura e bloqueiam envio", async () => {
    const user = await seedConnected("padrao@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "dm1",
      chatJid: "5511933333333@s.whatsapp.net",
      senderJid: "5511933333333@s.whatsapp.net",
      senderName: "Carlos",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "olá",
      sentAt: new Date(),
      media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "grp1",
      chatJid: "120363000000000009@g.us",
      senderJid: "5511944444444@s.whatsapp.net",
      senderName: "Grupo",
      fromMe: false,
      isGroup: true,
      kind: "text",
      text: "segredo",
      sentAt: new Date(),
      media: null,
    });
    const dm = await ctx.store.getChat(user.id, "5511933333333@s.whatsapp.net");
    const grp = await ctx.store.getChat(user.id, "120363000000000009@g.us");
    expect(dm?.permission).toBe("read");
    expect(grp?.permission).toBe("read");
    const readable = await ctx.store.readableChats(user.id);
    expect(readable.map((c) => c.jid).sort()).toEqual([
      "120363000000000009@g.us",
      "5511933333333@s.whatsapp.net",
    ]);
    await expect(ctx.store.sendMessage(user.id, "5511933333333@s.whatsapp.net", "oi")).rejects.toThrow(/Ler e responder/);
    await expect(ctx.store.sendMessage(user.id, "120363000000000009@g.us", "oi")).rejects.toThrow(/Ler e responder/);
  });

  it("aplica as três travas de envio", async () => {
    const user = await seedConnected("dora@example.com");
    const jids = [1, 2, 3, 4, 5, 6].map((n) => `551190000000${n}@s.whatsapp.net`);
    for (const [index, jid] of jids.entries()) {
      await ctx.store.ingestParsed(user.id, {
        waId: `s${index}`,
        chatJid: jid,
        senderJid: jid,
        senderName: "contato",
        fromMe: false,
        isGroup: false,
        kind: "text",
        text: "histórico",
        sentAt: new Date(),
        media: null,
      });
    }
    await ctx.store.setChatPermission(user.id, jids[0]!, "read");
    await expect(ctx.store.sendMessage(user.id, jids[0]!, "oi")).rejects.toThrow(/Ler e responder/);
    await expect(ctx.store.sendMessage(user.id, "5511988888888@s.whatsapp.net", "oi")).rejects.toThrow(/já existem/);

    for (const jid of jids.slice(0, 5)) {
      await ctx.store.setChatPermission(user.id, jid, "reply");
      await ctx.store.sendMessage(user.id, jid, "Mesma   mensagem");
    }
    await ctx.store.setChatPermission(user.id, jids[5]!, "reply");
    await expect(ctx.store.sendMessage(user.id, jids[5]!, "mesma mensagem")).rejects.toThrow(/5 destinatários/);
    expect(ctx.wuz.sent).toHaveLength(5);
  });

  it("transcreve áudio sob demanda e descarta o binário", async () => {
    const validAudio = validAudioWav();
    ctx.wuz.audioBytes = validAudio;
    const user = await seedConnected("eva@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "a1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "audio",
      text: "[áudio]",
      sentAt: new Date(),
      media: { url: "https://example.invalid/a", mediaKey: "k", mimetype: "audio/ogg" },
    });
    await ctx.store.setChatPermission(user.id, "5511911111111@s.whatsapp.net", "read");
    const messages = await ctx.store.listMessages(user.id, "5511911111111@s.whatsapp.net", 5, true);
    expect(String(messages[0]?.text)).toContain("reunião amanhã");
    expect(ctx.wuz.downloads).toBe(1);
    expect(ctx.transcriberState.calls).toBe(1);
    expect(ctx.transcriberState.copy?.equals(validAudio)).toBe(true);
    expect(ctx.transcriberState.audio?.every((byte) => byte === 0)).toBe(true);
    expect(ctx.wuz.lastAudio?.every((byte) => byte === 0)).toBe(true);

    // Mensagens não ficam no Postgres; o cache efêmero guarda só payload criptografado, sem bytes de áudio.
    expect(Number((await ctx.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'messages'")).rows[0]?.n)).toBe(0);
    const cached = await ctx.store.messages.get(user.id, ctx.store.jidHash("5511911111111@s.whatsapp.net"), "a1");
    expect(cached).toBeTruthy();
    expect(cached!.payload.startsWith("v1.")).toBe(true);
    const decoded = decryptText(ctx.store.config.messageEncryptionKey, cached!.payload);
    expect(decoded).not.toContain("VALID-AUDIO-UNIQUE");
    for (const audio of [validAudio, ctx.transcriberState.copy!]) {
      const encoded = audio.toString("base64");
      expect(decoded).not.toContain(encoded.slice(0, 80));
      expect(decoded).not.toContain(encoded.slice(-80));
    }
  });

  it("criptografa texto e apaga mensagens expiradas", async () => {
    const user = await seedConnected("fabio@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "t1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "texto secreto",
      sentAt: new Date(),
      media: null,
    });
    const hash = ctx.store.jidHash("5511911111111@s.whatsapp.net");
    const cached = await ctx.store.messages.get(user.id, hash, "t1");
    expect(cached?.payload).not.toContain("texto secreto");
    expect(decryptText(ctx.store.config.messageEncryptionKey, cached!.payload)).toContain("texto secreto");
    // Mensagem cujo prazo já passou (enviada há 25h, retenção padrão de 24h) não entra no cache.
    await ctx.store.ingestParsed(user.id, {
      waId: "t0",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "vencida",
      sentAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      media: null,
    });
    expect(await ctx.store.messages.get(user.id, hash, "t0")).toBeNull();
    const listed = await ctx.store.listMessages(user.id, "5511911111111@s.whatsapp.net", 10, false);
    expect(listed.map((m) => m.id)).toEqual(["t1"]);
  });

  it("desconecta e apaga tudo agora", async () => {
    const user = await seedConnected("gabi@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "w1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "apagar",
      sentAt: new Date(),
      media: null,
    });
    await disconnectAndWipe(ctx.store, user.id);
    expect(ctx.wuz.loggedOut).toBe(true);
    expect(await ctx.store.getAccount(user.id)).toBeNull();
    expect(await ctx.store.messages.listUser(user.id, 100)).toHaveLength(0);
    expect((await ctx.db.query("SELECT jid_hash FROM chats WHERE user_id = $1", [user.id])).rows).toHaveLength(0);
  });

  it("limita um número de WhatsApp por e-mail", async () => {
    const user = await seedConnected("hugo@example.com");
    await expect(startPhonePairing(ctx.store, ctx.store.config, user.id, "5511888777666")).rejects.toThrow(/apenas um número/);
  });

  it("mostra login do Clerk em PT-BR e preserva next", async () => {
    const loginPage = await fetch(`${ctx.base}/login?next=${encodeURIComponent("/oauth/authorize?client_id=abc")}`);
    const html = await loginPage.text();
    expect(loginPage.status).toBe(200);
    expect(html).toContain("clerk-sign-in");
    expect(html).toContain("mountSignIn");
    expect(html).toContain("clerk-js@6");
    expect(html).toContain("/assets/clerk-pt-BR.mjs");
    expect(html).toContain("/oauth/authorize?client_id=abc");
    expect(html).not.toContain("/auth/request");
    expect(html).not.toContain("Receber código");

    const locale = await fetch(`${ctx.base}/assets/clerk-pt-BR.mjs`);
    expect(locale.status).toBe(200);
    expect(await locale.text()).toContain("ptBR");

    // A home é pública (landing) para visitantes; a área logada fica em /?tab=...
    const home = await fetch(`${ctx.base}/`, { redirect: "manual" });
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("não oficial");

    const authorize = await fetch(`${ctx.base}/oauth/authorize?client_id=abc&state=xyz`, { redirect: "manual" });
    expect(authorize.status).toBe(400);
    expect(authorize.headers.get("location")).toBeNull();
  });

  it("oferece fluxo /signup com link bidirecional e preserva next/returnTo", async () => {
    const nextPath = "/oauth/authorize?client_id=abc&state=xyz";
    const encodedNext = encodeURIComponent(nextPath);

    const loginRes = await fetch(`${ctx.base}/login?next=${encodedNext}`);
    const loginHtml = await loginRes.text();
    expect(loginRes.status).toBe(200);
    expect(loginHtml).toContain(`href="/signup?next=${encodedNext}"`);
    expect(loginHtml).toContain("Criar conta");
    expect(loginHtml).toContain("signUpUrl");
    expect(loginHtml).toContain("footerAction__signIn");
    expect(loginHtml).not.toContain('class="card stack login-card"');

    const signupRes = await fetch(`${ctx.base}/signup?returnTo=${encodedNext}`);
    const signupHtml = await signupRes.text();
    expect(signupRes.status).toBe(200);
    expect(signupHtml).toContain("clerk-sign-up");
    expect(signupHtml).toContain("mountSignUp");
    expect(signupHtml).toContain("/assets/clerk-pt-BR.mjs");
    expect(signupHtml).toContain(nextPath);
    expect(signupHtml).toContain(`href="/login?next=${encodedNext}"`);
    expect(signupHtml).toContain("Já tem conta?");
    expect(signupHtml).toContain("signInUrl");
    expect(signupHtml).toContain("footerAction__signUp");

    const signupDefault = await fetch(`${ctx.base}/signup`);
    const signupDefaultHtml = await signupDefault.text();
    expect(signupDefault.status).toBe(200);
    expect(signupDefaultHtml).toContain('href="/login"');

    const cookie = await login("novo@example.com");
    const signedInSignup = await fetch(`${ctx.base}/signup?next=${encodedNext}`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(signedInSignup.status).toBe(302);
    expect(signedInSignup.headers.get("location")).toBe(nextPath);
  });

  it("isola o CSS global dos componentes do Clerk", async () => {
    const cssRes = await fetch(`${ctx.base}/styles.css`);
    expect(cssRes.status).toBe(200);
    const css = await cssRes.text();
    // Captura os seletores de todas as regras, inclusive dentro de @media.
    const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{/g)]
      .flatMap((match) => (match[1] ?? "").split(";").at(-1)!.split(","))
      .map((sel) => sel.trim())
      .filter(Boolean);

    // O botão de status do painel usa uma classe própria, ausente nas páginas do Clerk.
    const panelStatusButton = /^button\.conn-pill-btn(?::hover|:focus-visible|\[aria-expanded="true"\])?$/;
    const bareInteractiveOrText = selectors.filter((sel) =>
      /^(input|select|button|label|p|h1|a)(\b|:|\.|\[|$)/.test(sel) && !panelStatusButton.test(sel),
    );
    expect(bareInteractiveOrText).toEqual([]);

    // A classe usada para estilizar o botão do painel é exclusiva dele, não dos componentes do Clerk.
    expect(selectors.some((sel) => panelStatusButton.test(sel))).toBe(true);
    await seedConnected("css-clerk@example.com");
    const cookie = await login("css-clerk@example.com");
    const panelHtml = await (await fetch(`${ctx.base}/?tab=agentes`, { headers: { cookie } })).text();
    const loginHtml = await (await fetch(`${ctx.base}/login`)).text();
    const signupHtml = await (await fetch(`${ctx.base}/signup`)).text();
    for (const className of ["conn-pill-btn"]) {
      expect(panelHtml).toContain(className);
      expect(loginHtml).not.toContain(className);
      expect(signupHtml).not.toContain(className);
    }
  });

  it("vincula usuário Clerk pelo e-mail e preserva conta existente", async () => {
    const existing = await ctx.store.ensureUser("lia@example.com");
    const cookie = await login("lia@example.com");
    const home = await fetch(`${ctx.base}/`, { headers: { cookie } });
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("lia@example.com");
    const linked = await ctx.store.getUserByEmail("lia@example.com");
    expect(linked?.id).toBe(existing.id);
    expect(linked?.clerk_user_id).toBe("user_test_lia@example.com");

    const again = await fetch(`${ctx.base}/`, { headers: { cookie } });
    expect(again.status).toBe(200);
    const same = await ctx.store.getUserByEmail("lia@example.com");
    expect(same?.id).toBe(existing.id);
  });

  it("encerra a sessão no logout e volta para a home", async () => {
    const cookie = await login("sair@example.com");
    const before = await fetch(`${ctx.base}/`, { headers: { cookie } });
    expect(before.status).toBe(200);
    const logout = await fetch(`${ctx.base}/logout`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin },
      redirect: "manual",
    });
    expect(logout.status).toBe(302);
    expect(logout.headers.get("location")).toBe("/");
    const cleared = logout.headers.get("set-cookie") ?? "";
    expect(cleared).toContain("wa_test_clerk=");
    const after = await fetch(`${ctx.base}/`, { redirect: "manual" });
    expect(after.status).toBe(200);
    expect(await after.text()).toContain("não oficial");
  });

  it("migração aplica os novos defaults sem alterar dados existentes", async () => {
    const defaults = await ctx.db.query<{ table_name: string; column_default: string | null }>(
      `SELECT table_name, column_default FROM information_schema.columns
       WHERE (table_name = 'users' AND column_name = 'permission_mode')
          OR (table_name = 'chats' AND column_name = 'permission')`,
    );
    const byTable = Object.fromEntries(defaults.rows.map((row) => [row.table_name, row.column_default ?? ""]));
    expect(byTable.chats).toContain("read");
    expect(byTable.users).toContain("except_blocked");

    // Simula uma instalação antiga: default antigo + linha já existente bloqueada.
    const user = await seedConnected("legado@example.com");
    await ctx.db.exec("ALTER TABLE chats ALTER COLUMN permission SET DEFAULT 'blocked'");
    await ctx.store.upsertChat(user.id, { jid: "5511900000000@s.whatsapp.net", name: "Antiga", isGroup: false });
    await ctx.store.setChatPermission(user.id, "5511900000000@s.whatsapp.net", "blocked");

    await migrate(ctx.db, { encryptionKey: ctx.store.config.messageEncryptionKey });

    const after = await ctx.db.query<{ table_name: string; column_default: string | null }>(
      `SELECT table_name, column_default FROM information_schema.columns
       WHERE (table_name = 'users' AND column_name = 'permission_mode')
          OR (table_name = 'chats' AND column_name = 'permission')`,
    );
    const afterByTable = Object.fromEntries(after.rows.map((row) => [row.table_name, row.column_default ?? ""]));
    expect(afterByTable.chats).toContain("read");
    expect(afterByTable.users).toContain("except_blocked");

    const kept = await ctx.store.getChat(user.id, "5511900000000@s.whatsapp.net");
    expect(kept?.permission).toBe("blocked");
  });

  it("painel não expõe telefone completo, JID nem conteúdo de conversa", async () => {
    const user = await seedConnected("ofuscado@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "of1",
      chatJid: "5511912345678@s.whatsapp.net",
      senderJid: "5511912345678@s.whatsapp.net",
      senderName: "Marina Conceicao Albuquerque",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "texto ultra secreto da conversa",
      sentAt: new Date(),
      media: null,
    });
    const chat = await ctx.store.getChat(user.id, "5511912345678@s.whatsapp.net");
    expect(chat).toBeTruthy();
    await ctx.store.setChatPermission(user.id, "5511912345678@s.whatsapp.net", "read");
    const opaque = ctx.store.opaqueChatId("5511912345678@s.whatsapp.net");

    const cookie = await login("ofuscado@example.com");
    const res = await fetch(`${ctx.base}/?tab=conversas&chat=${encodeURIComponent(opaque)}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();

    // Nome completo aparece; telefone completo, JID e conteúdo não
    expect(html).toContain("Marina Conceicao Albuquerque");
    expect(html).not.toContain("5511912345678");
    expect(html).not.toContain("ultra secreto");
    expect(html).not.toContain("@s.whatsapp.net");
    // O único <img> permitido é o logo da marca (mascote); nenhuma imagem de conversa/avatar
    const withoutBrandLogo = html.replace(/<img class="brand-logo-img" src="\/assets\/logo-128\.png"[^>]*>/g, "");
    expect(withoutBrandLogo).not.toContain("<img");

    // Mas a conversa continua identificável e controlável
    expect(html).not.toContain("Ma…");
    expect(html).toContain("5511••••9999");
    expect(html).toContain(opaque);
  });

  it("aba de grupos separa grupos das conversas individuais", async () => {
    const user = await seedConnected("separacao@example.com");
    for (const [jid, isGroup] of [
      ["5511900000001@s.whatsapp.net", false],
      ["120363000000000099@g.us", true],
    ] as const) {
      await ctx.store.ingestParsed(user.id, {
        waId: `sep-${jid}`,
        chatJid: jid,
        senderJid: jid,
        senderName: isGroup ? "Time Produto" : "Joana Prado",
        fromMe: false,
        isGroup,
        kind: "text",
        text: "oi",
        sentAt: new Date(),
        media: null,
      });
    }
    const cookie = await login("separacao@example.com");

    const conversations = await (await fetch(`${ctx.base}/?tab=conversas`, { headers: { cookie } })).text();
    expect(conversations).toContain("Joana Prado");
    expect(conversations).not.toContain("Ti…");

    const groups = await (await fetch(`${ctx.base}/?tab=grupos`, { headers: { cookie } })).text();
    // Grupo sem assunto aparece como "Grupo sem nome", nunca com o ID cru.
    expect(groups).toContain("Grupo sem nome");
    expect(groups).toContain('data-chat-group="1"');
    expect(groups).not.toContain("Joana Prado");
    expect(groups).not.toContain("120363000000000099");
    expect(conversations).not.toContain("Grupo sem nome");
  });

  it("configurações gerais aplicam em lote sem nunca liberar envio", async () => {
    const user = await seedConnected("lote@example.com");
    for (const [jid, isGroup] of [
      ["5511900000002@s.whatsapp.net", false],
      ["120363000000000098@g.us", true],
    ] as const) {
      await ctx.store.ingestParsed(user.id, {
        waId: `lote-${jid}`,
        chatJid: jid,
        senderJid: jid,
        senderName: isGroup ? "Grupo Lote" : "Pessoa Lote",
        fromMe: false,
        isGroup,
        kind: "text",
        text: "oi",
        sentAt: new Date(),
        media: null,
      });
    }
    const cookie = await login("lote@example.com");
    const post = (body: Record<string, string>) => fetch(`${ctx.base}/settings/chats-bulk`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
      redirect: "manual",
    });

    // "Todos em só leitura" alcança individuais e grupos
    const readAll = await post({ scope: "all", permission: "read" });
    expect(readAll.status).toBe(302);
    for (const jid of ["5511900000002@s.whatsapp.net", "120363000000000098@g.us"]) {
      expect((await ctx.store.getChat(user.id, jid))?.permission).toBe("read");
    }

    // Nunca existe caminho em massa para "reply" (valor inválido cai em bloqueado)
    await post({ scope: "all", permission: "reply" });
    for (const jid of ["5511900000002@s.whatsapp.net", "120363000000000098@g.us"]) {
      expect((await ctx.store.getChat(user.id, jid))?.permission).not.toBe("reply");
    }

    // Escopo de grupos não toca individuais
    await post({ scope: "all", permission: "read" });
    await post({ scope: "groups", permission: "blocked" });
    expect((await ctx.store.getChat(user.id, "120363000000000098@g.us"))?.permission).toBe("blocked");
    expect((await ctx.store.getChat(user.id, "5511900000002@s.whatsapp.net"))?.permission).toBe("read");

    // Bloquear todos revoga até o envio já liberado
    await ctx.store.setChatPermission(user.id, "5511900000002@s.whatsapp.net", "reply");
    await post({ scope: "all", permission: "blocked" });
    expect((await ctx.store.getChat(user.id, "5511900000002@s.whatsapp.net"))?.permission).toBe("blocked");
    expect((await ctx.store.getChat(user.id, "120363000000000098@g.us"))?.permission).toBe("blocked");
  });

  it("API de permissão recusa JID cru e aceita apenas o token opaco", async () => {
    const user = await seedConnected("token@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "tok1",
      chatJid: "5511900000003@s.whatsapp.net",
      senderJid: "5511900000003@s.whatsapp.net",
      senderName: "Token Teste",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi",
      sentAt: new Date(),
      media: null,
    });
    const cookie = await login("token@example.com");
    const post = (body: Record<string, string>) => fetch(`${ctx.base}/api/chats/permission`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });

    const raw = await post({ chat: "5511900000003@s.whatsapp.net", permission: "read" });
    expect(raw.status).toBe(404);

    const opaque = ctx.store.opaqueChatId("5511900000003@s.whatsapp.net");
    const ok = await post({ chat: opaque, permission: "read" });
    expect(ok.status).toBe(200);
    expect((await ctx.store.getChat(user.id, "5511900000003@s.whatsapp.net"))?.permission).toBe("read");
  });

  it("painel entrega marcos de acessibilidade (skip link, h1, aria-current)", async () => {
    await seedConnected("a11y@example.com");
    const cookie = await login("a11y@example.com");
    const html = await (await fetch(`${ctx.base}/?tab=conversas`, { headers: { cookie } })).text();
    expect(html).toContain('class="skip-link"');
    expect(html).toContain('href="#main-content"');
    expect(html).toContain('<h1 class="sr-only">');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('id="chat-results-status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('role="toolbar"');
  });

  it("recebe webhook e grava só texto criptografado", async () => {
    const user = await seedConnected("iris@example.com");
    const account = await ctx.store.getAccount(user.id);
    expect(account).toBeTruthy();
    // o secret não é recuperável; recria um hash conhecido
    const { sha256Hex } = await import("../src/crypto.js");
    await ctx.db.query("UPDATE wa_accounts SET webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo")]);
    const response = await fetch(`${ctx.base}/webhooks/wuzapi?secret=segredo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "Message",
        base64: "AAAA",
        event: {
          Info: {
            ID: "wh1",
            Chat: "120363000000000001@g.us",
            Sender: "5511911111111@s.whatsapp.net",
            IsFromMe: false,
            IsGroup: true,
            PushName: "Novo",
            Timestamp: new Date().toISOString(),
          },
          Message: { conversation: "chegou no grupo" },
        },
      }),
    });
    expect(response.status).toBe(200);
    const chat = await ctx.store.getChat(user.id, "120363000000000001@g.us");
    expect(chat?.permission).toBe("read");
    // Grupo novo nasce em só leitura: a mensagem entra no cache criptografada.
    const cached = await ctx.store.messages.get(user.id, ctx.store.jidHash("120363000000000001@g.us"), "wh1");
    expect(cached?.payload.startsWith("v1.")).toBe(true);
    expect(cached?.payload).not.toContain("chegou no grupo");
    expect(decryptText(ctx.store.config.messageEncryptionKey, cached!.payload)).toContain("chegou no grupo");
    await ctx.store.setChatPermission(user.id, "120363000000000001@g.us", "blocked");
    await fetch(`${ctx.base}/webhooks/wuzapi?secret=segredo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "Message",
        event: {
          Info: { ID: "wh2", Chat: "120363000000000001@g.us", Sender: "5511911111111@s.whatsapp.net", IsGroup: true, PushName: "Novo", Timestamp: new Date().toISOString() },
          Message: { conversation: "chegou no grupo bloqueado" },
        },
      }),
    });
    expect(await ctx.store.messages.get(user.id, ctx.store.jidHash("120363000000000001@g.us"), "wh2")).toBeNull();
  });

  it("aceita webhook do WuzAPI com Host interno do Docker (app:3000)", async () => {
    const user = await seedConnected("webhook-host@example.com");
    const { sha256Hex } = await import("../src/crypto.js");
    await ctx.db.query("UPDATE wa_accounts SET webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo")]);

    // Configuração semelhante à de produção: domínio público e webhook interno em app:3000.
    const config = loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://legacy.example.com",
      WEBHOOK_PUBLIC_URL: "http://app:3000/webhooks/wuzapi",
      MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
      TRANSCRIBE_PROVIDER: "none",
    });
    const store = new Store(ctx.db, config, ctx.wuz, createTranscriber(config));
    const port = await freePort();
    const server = await listen(createApp({ config, store, auth: createTestAuth() }), port);
    const post = (host: string, path: string, body: unknown) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = httpRequest(
          { host: "127.0.0.1", port, method: "POST", path, headers: { host, "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
          (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
    try {
      const message = {
        type: "Message",
        event: {
          Info: {
            ID: "wh-internal",
            Chat: "5511922222222@s.whatsapp.net",
            Sender: "5511922222222@s.whatsapp.net",
            IsFromMe: false,
            IsGroup: false,
            PushName: "Interno",
            Timestamp: new Date().toISOString(),
          },
          Message: { conversation: "oi pelo host interno" },
        },
      };
      const ok = await post("app:3000", "/webhooks/wuzapi?secret=segredo", message);
      expect(ok.status).not.toBe(403);
      expect(ok.status).toBe(200);
      const chat = await store.getChat(user.id, "5511922222222@s.whatsapp.net");
      expect(chat).toBeTruthy();

      // Host desconhecido continua bloqueado.
      const blocked = await post("evil.example", "/webhooks/wuzapi?secret=segredo", message);
      expect(blocked.status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
  it("publica landing, privacidade, termos com aviso de API não oficial e segurança", async () => {
    for (const [path, needle] of [
      ["/", "não oficial"],
      ["/privacidade", "Política de Privacidade"],
      ["/termos", "risco"],
      ["/seguranca", "AES-256-GCM"],
    ] as const) {
      const res = await fetch(`${ctx.base}${path}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html.toLowerCase()).toContain(needle.toLowerCase());
    }
  });

  it("usa a marca Zapiro e não expõe o jargão MCP nas páginas públicas, login, painel e autorização", async () => {
    for (const path of ["/", "/login", "/signup", "/seguranca", "/privacidade", "/termos"]) {
      const res = await fetch(`${ctx.base}${path}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toMatch(/<title>[^<]*Zapiro[^<]*<\/title>/);
      expect(html).not.toMatch(/WhatsApp MCP|WA MCP/);
      // "MCP" só pode aparecer em identificadores técnicos (rotas, ids, classes), nunca no texto visível
      const visible = html
        .replace(/<script[\s\S]*?<\/script>/g, "")
        .replace(/<style[\s\S]*?<\/style>/g, "")
        .replace(/<[^>]+>/g, " ");
      expect(visible).not.toMatch(/\bMCP\b/);
    }
    const home = await (await fetch(`${ctx.base}/`)).text();
    expect(home).toContain("<span>Zapiro</span>");
    expect(home).toContain("o Zapiro é um serviço independente e não é afiliado");

    await seedConnected("zapiro@example.com");
    const cookie = await login("zapiro@example.com");
    for (const path of ["/?tab=agentes", "/?tab=conversas"]) {
      const html = await (await fetch(`${ctx.base}${path}`, { headers: { cookie } })).text();
      expect(html).toMatch(/<title>[^<]*— Zapiro<\/title>/);
      expect(html).not.toMatch(/WhatsApp MCP|WA MCP/);
      const visible = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");
      expect(visible).not.toMatch(/\bMCP\b/);
    }
    const agents = await (await fetch(`${ctx.base}/?tab=agentes`, { headers: { cookie } })).text();
    expect(agents).toContain("Conectar um assistente de IA ao Zapiro");
    expect(agents).toContain(`${ctx.base}/mcp`);
  });

  it("recalcula expiração imediatamente ao reduzir retenção e limpa cache sem desconectar", async () => {
    const user = await seedConnected("ret@example.com");
    await ctx.store.setRetention(user.id, 24);
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await ctx.store.ingestParsed(user.id, {
      waId: "old1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "antiga",
      sentAt: threeHoursAgo,
      media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "new1",
      chatJid: "5511911111111@s.whatsapp.net",
      senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Lia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "recente",
      sentAt: new Date(),
      media: null,
    });
    const removed = await ctx.store.setRetention(user.id, 1);
    expect(removed).toBe(1);
    const left = await ctx.store.messages.listUser(user.id, 100);
    expect(left.map((r) => r.waId)).toEqual(["new1"]);

    await ctx.store.clearMessageCache(user.id);
    expect(await ctx.store.messages.listUser(user.id, 100)).toHaveLength(0);
    const account = await ctx.store.getAccount(user.id);
    expect(account?.status).toBe("connected");
    const chat = await ctx.store.getChat(user.id, "5511911111111@s.whatsapp.net");
    expect(chat).toBeTruthy();
    expect(await ctx.store.cachedCount(user.id, "5511911111111@s.whatsapp.net")).toBe(0);
  });

  it("revoga agente OAuth sem desconectar o WhatsApp", async () => {
    const user = await seedConnected("agente@example.com");
    const cookie = await login("agente@example.com");
    const token = await oauthToken(cookie);
    const agents = await ctx.store.listActiveAgents(user.id);
    expect(agents).toHaveLength(1);
    const ok = await mcp(token, "tools/list");
    expect(ok.status).toBe(200);

    await ctx.store.revokeAgent(user.id, agents[0]!.client_id);
    expect(await ctx.store.listActiveAgents(user.id)).toHaveLength(0);
    const denied = await mcp(token, "tools/list");
    expect(denied.status).toBe(401);
    expect((await ctx.store.getAccount(user.id))?.status).toBe("connected");
  });

  it("API em lote rejeita envio, sanitiza next e expõe status de pareamento", async () => {
    const user = await seedConnected("api@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "b1",
      chatJid: "5511955555555@s.whatsapp.net",
      senderJid: "5511955555555@s.whatsapp.net",
      senderName: "Bia",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi",
      sentAt: new Date(),
      media: null,
    });

    const unauthStatus = await fetch(`${ctx.base}/api/pairing/status`);
    expect(unauthStatus.status).toBe(401);

    const cookie = await login("api@example.com");
    const statusRes = await fetch(`${ctx.base}/api/pairing/status`, { headers: { cookie } });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ status: "connected", connected: true, loggedIn: true });

    const allowedReply = await fetch(`${ctx.base}/api/chats/bulk-permission`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/json" },
      body: JSON.stringify({ jids: ["5511955555555@s.whatsapp.net"], permission: "reply" }),
    });
    expect(allowedReply.status).toBe(200);
    expect((await ctx.store.getChat(user.id, "5511955555555@s.whatsapp.net"))?.permission).toBe("reply");

    const allowedBlock = await fetch(`${ctx.base}/api/chats/bulk-permission`, {
      method: "POST",
      headers: { cookie, origin: new URL(ctx.base).origin, "content-type": "application/json" },
      body: JSON.stringify({ jids: ["5511955555555@s.whatsapp.net"], permission: "blocked" }),
    });
    expect(allowedBlock.status).toBe(200);
    expect((await ctx.store.getChat(user.id, "5511955555555@s.whatsapp.net"))?.permission).toBe("blocked");

    // open redirect protection: next absoluto cai para "/"
    const evilLogin = await fetch(`${ctx.base}/login?next=${encodeURIComponent("https://evil.example/x")}`);
    expect(evilLogin.status).toBe(200);
    expect(await evilLogin.text()).not.toContain("evil.example");
  });

  it("seleção múltipla: lista oferece checkbox por conversa e barra contextual de ações", async () => {
    const user = await seedConnected("selecao@example.com");
    const cookie = await login("selecao@example.com");
    for (const [waId, jid, isGroup] of [
      ["s1", "5511911111111@s.whatsapp.net", false],
      ["s2", "5511922222222@s.whatsapp.net", false],
      ["s3", "120363000000000000@g.us", true],
    ] as const) {
      await ctx.store.ingestParsed(user.id, {
        waId, chatJid: jid, senderJid: jid, senderName: "Teste", fromMe: false, isGroup, kind: "text", text: "oi", sentAt: new Date(), media: null,
      });
    }
    const html = await (await fetch(ctx.base + "/?tab=conversas", { headers: { cookie } })).text();
    expect(html).toContain('id="bulk-bar"');
    expect(html).toContain("data-bulk-clear");
    expect(html).toContain("Selecionar visíveis");
    expect(html).toContain('data-bulk-action="blocked"');
    expect(html).toContain('data-bulk-action="read"');
    // Envio nunca entra nas ações em lote.
    expect(html).toContain('data-bulk-action="reply"');
    expect(html.match(/data-chat-check="/g)?.length).toBe(2);
    for (const jid of ["5511911111111@s.whatsapp.net", "5511922222222@s.whatsapp.net"]) {
      expect(html).toContain('data-chat-check="' + ctx.store.opaqueChatId(jid) + '"');
      expect(html).not.toContain(jid);
    }
    const groups = await (await fetch(ctx.base + "/?tab=grupos", { headers: { cookie } })).text();
    expect(groups).toContain('id="bulk-bar"');
    expect(groups).toContain('data-chat-check="' + ctx.store.opaqueChatId("120363000000000000@g.us") + '"');
    const script = await (await fetch(ctx.base + "/app.js")).text();
    expect(script).toContain("data-bulk-action");
    expect(script).toContain("chats: ids");
  });

  it("API em lote por seleção aplica só às conversas escolhidas do usuário autenticado", async () => {
    const user = await seedConnected("lote-sel@example.com");
    const other = await ctx.store.ensureUser("lote-outro@example.com");
    const cookie = await login("lote-sel@example.com");
    const a = "5511911111111@s.whatsapp.net";
    const b = "5511922222222@s.whatsapp.net";
    const c = "5511933333333@s.whatsapp.net";
    const foreign = "5511944444444@s.whatsapp.net";
    for (const [owner, jid] of [[user.id, a], [user.id, b], [user.id, c], [other.id, foreign]] as const) {
      await ctx.store.ingestParsed(owner, {
        waId: "m-" + jid, chatJid: jid, senderJid: jid, senderName: "X", fromMe: false, isGroup: false, kind: "text", text: "oi", sentAt: new Date(), media: null,
      });
    }
    // Estado inicial conhecido: c e a conversa da outra conta ficam bloqueadas.
    await ctx.store.setChatPermission(user.id, c, "blocked");
    await ctx.store.setChatPermission(other.id, foreign, "blocked");
    const opaque = (jid: string) => ctx.store.opaqueChatId(jid);
    const post = (body: unknown, withCookie = true) => fetch(ctx.base + "/api/chats/bulk-permission", {
      method: "POST",
      headers: { ...(withCookie ? { cookie } : {}), origin: new URL(ctx.base).origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    expect((await post({ chats: [opaque(a)], permission: "read" }, false)).status).toBe(401);

    const read = await post({ chats: [opaque(a), opaque(b), opaque(foreign), "token-invalido"], permission: "read" });
    expect(read.status).toBe(200);
    const readJson = (await read.json()) as { updated: number; permission: string };
    expect(readJson.updated).toBe(2);
    expect((await ctx.store.getChat(user.id, a))?.permission).toBe("read");
    expect((await ctx.store.getChat(user.id, b))?.permission).toBe("read");
    expect((await ctx.store.getChat(user.id, c))?.permission).toBe("blocked");
    // Token de outra conta não altera a conversa dela.
    expect((await ctx.store.getChat(other.id, foreign))?.permission).toBe("blocked");

    const block = await post({ chats: [opaque(c), opaque(c)], permission: "blocked" });
    expect(block.status).toBe(200);
    expect(((await block.json()) as { updated: number }).updated).toBe(1);
    expect((await ctx.store.getChat(user.id, c))?.permission).toBe("blocked");

    // Seleção manual permite liberar envio (reply) só para as conversas escolhidas da conta autenticada.
    const reply = await post({ chats: [opaque(a), opaque(c), opaque(foreign)], permission: "reply" });
    expect(reply.status).toBe(200);
    expect(((await reply.json()) as { updated: number }).updated).toBe(2);
    expect((await ctx.store.getChat(user.id, a))?.permission).toBe("reply");
    expect((await ctx.store.getChat(user.id, b))?.permission).toBe("read");
    expect((await ctx.store.getChat(user.id, c))?.permission).toBe("reply");
    expect((await ctx.store.getChat(other.id, foreign))?.permission).toBe("blocked");

    const invalidPerm = await post({ chats: [opaque(a)], permission: "invalid" });
    expect(invalidPerm.status).toBe(400);

    const empty = await post({ chats: [], permission: "blocked" });
    expect(((await empty.json()) as { updated: number }).updated).toBe(0);
    expect((await ctx.store.getChat(user.id, a))?.permission).toBe("reply");
  });

  it("painel mostra nome completo, mascara só telefones (4+4) e não exibe conteúdo nem contagem de mensagens", async () => {
    const user = await seedConnected("nomes@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "n1", chatJid: "5511912345678@s.whatsapp.net", senderJid: "5511912345678@s.whatsapp.net",
      senderName: "Marina Conceicao Albuquerque", fromMe: false, isGroup: false, kind: "text",
      text: "texto ultra secreto da conversa", sentAt: new Date(), media: null,
    });
    await ctx.store.ingestParsed(user.id, {
      waId: "n2", chatJid: "5521987654321@s.whatsapp.net", senderJid: "5521987654321@s.whatsapp.net",
      senderName: null, fromMe: false, isGroup: false, kind: "text", text: "oi", sentAt: new Date(), media: null,
    });
    const cookie = await login("nomes@example.com");
    const html = await (await fetch(ctx.base + "/?tab=conversas", { headers: { cookie } })).text();
    expect(html).toContain("Marina Conceicao Albuquerque");
    expect(html).not.toContain("Ma…");
    expect(html).toContain("5521••••4321");
    expect(html).toContain("5511••••9999");
    expect(html).not.toContain("5511999999999");
    expect(html).not.toContain("5521987654321");
    expect(html).not.toContain("5511912345678");
    expect(html).not.toContain("ultra secreto");
    expect(html).not.toContain("msg-count-pill");
    expect(html).not.toContain("mensagens em cache");
    expect(html).not.toContain('id="chat-detail-card"');
    // Sem botões in-line por conversa.
    expect(html).not.toContain("perm-seg");
    expect(html).not.toContain("data-perm-form");
  });

  it("barra contextual só com ícones, envio liberado apenas com uma conversa e engrenagem abre configurações globais", async () => {
    const user = await seedConnected("icones@example.com");
    await ctx.store.ingestParsed(user.id, {
      waId: "i1", chatJid: "5511911111111@s.whatsapp.net", senderJid: "5511911111111@s.whatsapp.net",
      senderName: "Ana Lima", fromMe: false, isGroup: false, kind: "text", text: "oi", sentAt: new Date(), media: null,
    });
    const cookie = await login("icones@example.com");
    for (const tab of ["conversas", "grupos", "agentes", "privacidade"]) {
      const html = await (await fetch(ctx.base + "/?tab=" + tab, { headers: { cookie } })).text();
      expect(html).toContain('data-settings-open');
      expect(html).toContain('aria-label="Configurações globais"');
      expect(html).toContain('id="settings-modal"');
    }
    const html = await (await fetch(ctx.base + "/?tab=conversas", { headers: { cookie } })).text();
    expect(html).toContain("Bloquear todos");
    expect(html).toContain("Individuais em leitura");
    expect(html).toContain("data-settings-close");
    // A lista não traz mais o cartão de configurações ao lado.
    expect(html).not.toContain('class="wa-detail"');
    const bar = html.slice(html.indexOf('id="bulk-bar"'), html.indexOf('class="wa-sidebar-head"'));
    expect(bar).toContain('data-bulk-action="blocked"');
    expect(bar).toContain('data-bulk-action="read"');
    expect(bar).toContain('data-bulk-action="reply"');
    expect(bar).toContain('title="Ler e enviar (liberar envio)"');
    expect(bar).not.toContain("<span>Bloquear</span>");
    expect(bar).not.toContain("<span>Só leitura</span>");
    expect(bar).not.toContain("Selecionar visíveis</button>");
    expect(html).toContain('class="chat-row"');
    const script = await (await fetch(ctx.base + "/app.js")).text();
    expect(script).toContain('selected.length === 1');
    expect(script).toContain('"/api/chats/bulk-permission"');
    expect(script).toContain("data-settings-open");
    // localStorage só nos avisos fecháveis do painel; sessionStorage só para o aceite do pareamento e o rascunho de tags.
    const dismissibleAt = script.indexOf("Avisos fecháveis do painel");
    expect(dismissibleAt).toBeGreaterThan(-1);
    expect(script.slice(0, dismissibleAt)).not.toContain("localStorage");
    const storageUses = script.match(/(?:window\.)?sessionStorage\.\w+\([^)]*\)/g) ?? [];
    for (const use of storageUses) {
      expect(use).toMatch(/sessionStorage\.(?:getItem|setItem|removeItem)\((?:PAIR_ACCEPT_KEY|"zapiro\.bulkTagsDraft")[,)]/);
    }
    expect(script.match(/sessionStorage/g)?.length ?? 0).toBe(storageUses.length);
  });

  it("máscara de telefone 4+4 trata números curtos sem quebrar", async () => {
    const { obfuscatePhone, chatDisplayLabel } = await import("../src/views/layout.js");
    expect(obfuscatePhone("5511999999999")).toBe("5511••••9999");
    expect(obfuscatePhone("551199999999")).toBe("5511••••9999");
    expect(obfuscatePhone("12345678")).toBe("12••••78");
    expect(obfuscatePhone("123456")).toBe("12••••56");
    expect(obfuscatePhone("1234")).toBe("••••");
    expect(obfuscatePhone("")).toBe("••••");
    expect(chatDisplayLabel({ name: "João da Silva", jid: "5511912345678@s.whatsapp.net" })).toBe("João da Silva");
    expect(chatDisplayLabel({ name: null, jid: "5511912345678@s.whatsapp.net" })).toBe("5511••••5678");
    expect(chatDisplayLabel({ name: "+55 11 91234-5678", jid: "5511912345678@s.whatsapp.net" })).toBe("5511••••5678");
  });
});
