import { request as httpRequest, createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

let server: Server | null = null;
const openDbs: Db[] = [];

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  const pending = openDbs.splice(0);
  await Promise.allSettled(pending.map((db) => db.close()));
});

async function start(legacy: string | undefined) {
  const db: Db = await createPgliteDb();
  openDbs.push(db);
  await migrate(db);
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "https://zapiro.app",
    LEGACY_PUBLIC_BASE_URLS: legacy,
    WEBHOOK_PUBLIC_URL: "http://app:3000/webhooks/wuzapi",
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const wuz = new FakeWuzapi();
  const store = new Store(db, config, wuz, createTranscriber(config));
  const portServer = createServer();
  await new Promise<void>((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const addr = portServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((resolve) => portServer.close(() => resolve()));
  server = createServer(createApp({ config, store, auth: createTestAuth() }));
  await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
  const call = (host: string, path: string, headers: Record<string, string> = {}, method = "GET", body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, method, path, headers: { host, ...headers, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) } },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  return { db, call };
}

describe("transição de domínio para zapiro.app", () => {
  it("aceita o host legado e anuncia issuer/resource conforme o host acessado", async () => {
    const { call } = await start("https://legacy.example.com");
    const novo = await call("zapiro.app", "/.well-known/oauth-authorization-server");
    expect(novo.status).toBe(200);
    expect(JSON.parse(novo.body).issuer).toBe("https://zapiro.app");

    const legado = await call("legacy.example.com", "/.well-known/oauth-authorization-server");
    expect(legado.status).toBe(200);
    expect(JSON.parse(legado.body).issuer).toBe("https://legacy.example.com");

    const prmLegado = await call("legacy.example.com", "/.well-known/oauth-protected-resource");
    expect(JSON.parse(prmLegado.body).resource).toBe("https://legacy.example.com/mcp");
    const prmNovo = await call("zapiro.app", "/.well-known/oauth-protected-resource/mcp");
    expect(JSON.parse(prmNovo.body).resource).toBe("https://zapiro.app/mcp");

    expect((await call("outro.example.com", "/health")).status).toBe(403);
  });

  it("rejeita o host legado quando LEGACY_PUBLIC_BASE_URLS não está definido", async () => {
    const { call } = await start(undefined);
    expect((await call("legacy.example.com", "/health")).status).toBe(403);
    expect((await call("zapiro.app", "/health")).status).toBe(200);
  });

  it("mantém válido um token OAuth emitido para o recurso legado", async () => {
    const { db, call } = await start("https://legacy.example.com");
    await db.query("INSERT INTO users (id, email) VALUES ($1, $2)", ["u-legado", "legado@example.com"]);
    await db.query(
      "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method) VALUES ($1, NULL, $2, $3, $4)",
      ["cli-legado", "Assistente", JSON.stringify(["https://example.com/cb"]), "none"],
    );
    await db.query(
      "INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at, refresh_expires_at) VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '1 hour', NOW() + INTERVAL '30 days')",
      [sha256Hex("tok-legado"), sha256Hex("ref-legado"), "cli-legado", "u-legado", "https://legacy.example.com/mcp", "mcp whatsapp.read"],
    );
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const res = await call(
      "legacy.example.com",
      "/mcp",
      { authorization: "Bearer tok-legado", "content-type": "application/json", accept: "application/json, text/event-stream" },
      "POST",
      body,
    );
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });

  it("initialize anuncia os ícones do serverInfo na mesma origem do host acessado", async () => {
    const { db, call } = await start("https://legacy.example.com");
    await db.query("INSERT INTO users (id, email) VALUES ($1, $2)", ["u-info", "info@example.com"]);
    await db.query(
      "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method) VALUES ($1, NULL, $2, $3, $4)",
      ["cli-info", "Assistente", JSON.stringify(["https://example.com/cb"]), "none"],
    );
    for (const [token, host] of [["tok-info-novo", "zapiro.app"], ["tok-info-legado", "legacy.example.com"]] as const) {
      await db.query(
        "INSERT INTO oauth_tokens (token_hash, refresh_hash, client_id, user_id, resource, scope, expires_at, refresh_expires_at) VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '1 hour', NOW() + INTERVAL '30 days')",
        [sha256Hex(token), sha256Hex(token + "-ref"), "cli-info", "u-info", "https://" + host + "/mcp", "mcp whatsapp.read"],
      );
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "teste", version: "1.0.0" } },
      });
      const res = await call(
        host,
        "/mcp",
        { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" },
        "POST",
        body,
      );
      expect(res.status).toBe(200);
      const dataLine = res.body.split("\n").find((line) => line.startsWith("data:"));
      const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : res.body);
      const serverInfo = payload.result.serverInfo as { name: string; title?: string; icons?: Array<{ src: string; mimeType?: string }> };
      expect(serverInfo.name).toBe("zapiro");
      expect(serverInfo.title).toBe("Zapiro");
      expect(serverInfo.icons?.length).toBe(4);
      expect(serverInfo.icons?.[0]?.mimeType).toBe("image/png");
      for (const icon of serverInfo.icons ?? []) {
        expect(new URL(icon.src).origin).toBe("https://" + host);
      }
    }
  });
});

