import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { refreshConnection, startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { chatDisplayLabel } from "../src/views/layout.js";
import { createWuzapiClient, parseGroupList } from "../src/wuzapi.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const GROUP_A = "120363000000000101@g.us";
const GROUP_B = "120363000000000202@g.us";
const GROUP_C = "120363000000000303@g.us";

let db: Db;
let store: Store;
let wuz: FakeWuzapi;
let server: Server;
let base: string;

async function seedConnected(email: string) {
  const user = await store.ensureUser(email);
  await startPhonePairing(store, store.config, user.id, "5511999999999");
  wuz.loggedIn = true;
  wuz.connected = true;
  await db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
  return user;
}

async function groupMessage(userId: string, jid: string, text: string, senderName = "Alguém") {
  await store.ingestParsed(userId, {
    waId: `g-${jid}-${Math.random()}`,
    chatJid: jid,
    senderJid: "5511988887777@s.whatsapp.net",
    senderName,
    fromMe: false,
    isGroup: true,
    kind: "text",
    text,
    sentAt: new Date(),
    media: null,
  });
}

beforeEach(async () => {
  db = await createPgliteDb();
  await migrate(db);
  wuz = new FakeWuzapi();
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: base,
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  store = new Store(db, config, wuz, createTranscriber(config));
  const app = createApp({ config, store, auth: createTestAuth() });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await db.close();
});

describe("nomes de grupos", () => {
  it("lê os assuntos da resposta de /group/list do WuzAPI 1.1.2", async () => {
    // Formato real: Respond() embrulha o JSON serializado de { Groups: [types.GroupInfo] }.
    const payload = {
      code: 200,
      success: true,
      data: {
        Groups: [
          { JID: GROUP_A, OwnerJID: "x", Name: "Família Monteiro", Topic: "descrição" },
          { JID: GROUP_B, Name: "" },
          { JID: "5511999999999@s.whatsapp.net", Name: "não é grupo" },
        ],
      },
    };
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const client = createWuzapiClient("http://wuzapi:8080", "admin", fakeFetch);
    const groups = await client.listGroups("tok");
    expect(calls[0]).toBe("http://wuzapi:8080/group/list");
    expect(groups).toEqual([
      { jid: GROUP_A, name: "Família Monteiro" },
      { jid: GROUP_B, name: "" },
    ]);

    expect(parseGroupList({ groups: [{ jid: GROUP_C, subject: "  Time Produto  " }] })).toEqual([
      { jid: GROUP_C, name: "Time Produto" },
    ]);
    expect(parseGroupList({ Groups: [{ JID: { User: "120363000000000101", Server: "g.us" }, Name: "Obj" }] })).toEqual([
      { jid: GROUP_A, name: "Obj" },
    ]);
    expect(parseGroupList(null)).toEqual([]);
    expect(parseGroupList({ Groups: null })).toEqual([]);
  });

  it("guarda e atualiza nomes de grupos sem apagar permissões nem nomes conhecidos", async () => {
    const user = await seedConnected("store-grupos@example.com");
    await groupMessage(user.id, GROUP_A, "mensagem secreta do grupo");
    await store.setChatPermission(user.id, GROUP_A, "read");

    wuz.groupsList = [{ jid: GROUP_A, name: "Família Monteiro" }, { jid: GROUP_B, name: "Trabalho Equipe" }];
    await store.syncConversations(user.id);

    let a = await store.getChat(user.id, GROUP_A);
    expect(a?.name).toBe("Família Monteiro");
    expect(a?.permission).toBe("read");
    const b = await store.getChat(user.id, GROUP_B);
    expect(b?.name).toBe("Trabalho Equipe");
    expect(b?.is_group).toBe(true);
    expect(b?.permission).toBe("read");

    // Renomear o grupo atualiza o nome e mantém a permissão.
    wuz.groupsList = [{ jid: GROUP_A, name: "Família ❤️" }];
    await store.syncGroupNames(user.id, undefined, true);
    a = await store.getChat(user.id, GROUP_A);
    expect(a?.name).toBe("Família ❤️");
    expect(a?.permission).toBe("read");

    // Nome vazio/nulo não apaga um nome já conhecido.
    wuz.groupsList = [{ jid: GROUP_A, name: "" }];
    await store.syncGroupNames(user.id, undefined, true);
    await store.upsertChat(user.id, { jid: GROUP_A, isGroup: true, name: null });
    await store.upsertChat(user.id, { jid: GROUP_A, isGroup: true, name: "   " });
    await groupMessage(user.id, GROUP_A, "outra mensagem");
    a = await store.getChat(user.id, GROUP_A);
    expect(a?.name).toBe("Família ❤️");
    expect(a?.permission).toBe("read");

    // Grupo novo sem nome não é criado só pela lista.
    wuz.groupsList = [{ jid: GROUP_C, name: "" }];
    await store.syncGroupNames(user.id, undefined, true);
    expect(await store.getChat(user.id, GROUP_C)).toBeNull();
  });

  it("limita as consultas a /group/list para não sobrecarregar o WuzAPI", async () => {
    const user = await seedConnected("throttle@example.com");
    wuz.groupsList = [{ jid: GROUP_A, name: "Grupo A" }];
    await store.syncConversations(user.id);
    await store.syncConversations(user.id);
    await store.syncConversations(user.id);
    expect(wuz.listGroupsCalls).toBe(1);
  });

  it("contas já conectadas recebem os nomes na rotina periódica, sem reconectar", async () => {
    const user = await seedConnected("ja-conectado@example.com");
    await groupMessage(user.id, GROUP_A, "oi grupo");
    expect((await store.getChat(user.id, GROUP_A))?.name).toBeNull();

    wuz.groupsList = [{ jid: GROUP_A, name: "Condomínio Bloco B" }];
    const refreshed = await refreshConnection(store, user.id);
    expect(refreshed.status).toBe("connected");
    expect((await store.getChat(user.id, GROUP_A))?.name).toBe("Condomínio Bloco B");
    expect(wuz.loggedOut).toBe(false);
  });

  it("aba Grupos mostra o nome completo sem ofuscar e usa o ID mascarado só sem nome", async () => {
    const user = await seedConnected("ui-grupos@example.com");
    await groupMessage(user.id, GROUP_A, "conteúdo sigiloso do grupo alfa");
    await groupMessage(user.id, GROUP_B, "conteúdo sigiloso do grupo beta");
    await groupMessage(user.id, GROUP_C, "conteúdo sigiloso do grupo gama");
    wuz.groupsList = [
      { jid: GROUP_A, name: "Família Monteiro & Amigos" },
      { jid: GROUP_B, name: "2026" },
    ];
    await store.syncConversations(user.id);
    await store.ingestParsed(user.id, {
      waId: "ind-1",
      chatJid: "5511912345678@s.whatsapp.net",
      senderJid: "5511912345678@s.whatsapp.net",
      senderName: "Marina Conceicao",
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "mensagem individual secreta",
      sentAt: new Date(),
      media: null,
    });

    const cookie = await testAuthCookie("ui-grupos@example.com");
    const groups = await (await fetch(`${base}/?tab=grupos`, { headers: { cookie } })).text();
    expect(groups).toContain("Família Monteiro &amp; Amigos");
    expect(groups).toContain('data-chat-search="família monteiro &amp; amigos grupo"');
    expect(groups).toContain(">2026<");
    expect(groups).not.toContain("1203••••0101");
    expect(groups).not.toContain("1203••••0202");
    // Grupo sem nome mostra "Grupo sem nome", nunca o ID mascarado.
    expect(groups).toContain("Grupo sem nome");
    expect(groups).not.toContain("1203••••0303");
    expect(groups).not.toContain("120363000000000");
    expect(groups).not.toContain("@g.us");
    // Nenhuma mensagem de grupo aparece.
    expect(groups).not.toContain("sigiloso");
    expect(groups).not.toContain("mensagem individual secreta");

    const conversas = await (await fetch(`${base}/?tab=conversas`, { headers: { cookie } })).text();
    expect(conversas).toContain("Marina Conceicao");
    expect(conversas).toContain("5511••••9999");
    expect(conversas).not.toContain("5511912345678");
    expect(conversas).not.toContain("mensagem individual secreta");
  });

  it("rótulo de grupo com nome nunca é mascarado", () => {
    expect(chatDisplayLabel({ name: "Projeto 5511999999999", jid: GROUP_A, is_group: true })).toBe("Projeto 5511999999999");
    expect(chatDisplayLabel({ name: "120363000000000101", jid: GROUP_A, is_group: true })).toBe("120363000000000101");
    expect(chatDisplayLabel({ name: null, jid: GROUP_A, is_group: true })).toBe("Grupo sem nome");
    expect(chatDisplayLabel({ name: "+55 11 91234-5678", jid: "5511912345678@s.whatsapp.net" })).toBe("5511••••5678");
  });
});
