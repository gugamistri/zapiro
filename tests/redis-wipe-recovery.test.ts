import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const HOUR = 3600_000;
const LIA = "5511911111111@s.whatsapp.net";
const BOB = "5511922222222@s.whatsapp.net";

interface Ctx { db: Db; store: Store; wuz: FakeWuzapi; cache: MemoryMessageCache; server: Server }
let ctx: Ctx;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function makeStore(db: Db, wuz: FakeWuzapi, cache: MemoryMessageCache, base: string): Store {
  const config = loadConfig({ NODE_ENV: "test", PUBLIC_BASE_URL: base, MESSAGE_ENCRYPTION_KEY: "a".repeat(64), TRANSCRIBE_PROVIDER: "none" });
  return new Store(db, config, wuz, createTranscriber(config), cache);
}

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const store = makeStore(db, wuz, cache, base);
  const app = createApp({ config: store.config, store, auth: createTestAuth() });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx = { db, store, wuz, cache, server };
  (ctx as Ctx & { base?: string }).base = base;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => ctx.server.close((err) => (err ? reject(err) : resolve())));
  await ctx.db.close();
});

async function seedConnected(email: string) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, "5511999999999");
  await ctx.db.query("UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1", [user.id, sha256Hex("segredo-" + user.id)]);
  return user;
}

function hmsg(id: string, chat: string, opts: { text?: string; hoursAgo?: number } = {}) {
  return {
    message: {
      key: { remoteJID: chat, fromMe: false, ID: id },
      messageTimestamp: Math.floor((Date.now() - (opts.hoursAgo ?? 0.2) * HOUR) / 1000),
      pushName: "Nome",
      message: { conversation: opts.text ?? "texto " + id },
    },
  };
}

function sync(conversations: unknown[], syncType: string | number = 3) {
  return { Data: { syncType, conversations } };
}

async function cachedIds(userId: string, jid: string): Promise<string[]> {
  const entries = await ctx.cache.listChat(userId, ctx.store.jidHash(jid), 1000);
  return entries.map((e) => e.waId).sort();
}

/** Simula a perda da memória temporária: mensagens, âncoras em memória e marcador somem. */
function wipeCache(): void {
  const internals = ctx.cache as unknown as { records: Map<string, unknown>; anchors: Map<string, unknown>; epochMarker: string | null };
  internals.records.clear();
  internals.anchors.clear();
  internals.epochMarker = null;
}

describe("recuperação automática depois que a memória temporária perde os dados", () => {
  it("detecta a perda pelo marcador e pede o histórico só das conversas liberadas", async () => {
    const user = await seedConnected("recover@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-2", LIA, { hoursAgo: 1 }), hmsg("lia-1", LIA, { hoursAgo: 2 })] },
      { ID: BOB, messages: [hmsg("bob-1", BOB, { hoursAgo: 1 })] },
    ]));
    await ctx.store.setChatPermission(user.id, BOB, "blocked");
    // Primeira verificação grava o marcador (cache novo) — considera perda e pede o que faltar.
    await ctx.store.recoverLostCache();
    // Repõe o cache como se o histórico tivesse voltado e fixa o marcador.
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-2", LIA, { hoursAgo: 1 }), hmsg("lia-1", LIA, { hoursAgo: 2 })] },
    ]));
    ctx.wuz.historyRequests.length = 0;

    await ctx.store.recoverLostCache();
    expect(ctx.wuz.historyRequests).toHaveLength(0);

    wipeCache();
    expect(await cachedIds(user.id, LIA)).toEqual([]);
    await ctx.store.recoverLostCache();
    const requested = ctx.wuz.historyRequests.map((r) => r.chatJid);
    expect(requested).toContain(LIA);
    expect(requested).not.toContain(BOB);

    // O celular responde com o lote sob demanda; as mensagens voltam criptografadas ao cache.
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { hoursAgo: 2 })] },
    ], "ON_DEMAND"));
    expect(await cachedIds(user.id, LIA)).toContain("lia-1");
    // Reenvio do mesmo lote não duplica.
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { hoursAgo: 2 })] },
    ], "ON_DEMAND"));
    expect((await cachedIds(user.id, LIA)).filter((id) => id === "lia-1")).toHaveLength(1);
    expect(await cachedIds(user.id, BOB)).toEqual([]);
  });

  it("reinício do processo com o cache intacto não dispara recuperação", async () => {
    const user = await seedConnected("intact@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { hoursAgo: 1 })] },
    ]));
    await ctx.store.recoverLostCache();
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { hoursAgo: 1 })] },
    ]));
    ctx.wuz.historyRequests.length = 0;
    const base = (ctx as Ctx & { base?: string }).base!;
    const restarted = makeStore(ctx.db, ctx.wuz, ctx.cache, base);
    await restarted.recoverLostCache();
    expect(ctx.wuz.historyRequests).toHaveLength(0);
  });

  it("não pede histórico de conversa cuja última atividade está fora da retenção", async () => {
    const user = await seedConnected("old@example.com");
    await ctx.store.ingestHistorySyncEvent(user.id, sync([
      { ID: LIA, messages: [hmsg("lia-1", LIA, { hoursAgo: 1 })] },
    ]));
    await ctx.store.recoverLostCache();
    ctx.wuz.historyRequests.length = 0;
    await ctx.db.query("UPDATE chats SET last_message_at = $2 WHERE user_id = $1", [user.id, new Date(Date.now() - 72 * HOUR).toISOString()]);
    wipeCache();
    await ctx.store.recoverLostCache();
    expect(ctx.wuz.historyRequests).toHaveLength(0);
  });
});
