import { createServer } from "node:http";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPgDb, migrate } from "./db.js";
import { createMessageCache } from "./message-cache.js";
import { cleanupExpiredMediaFiles, createMediaUploadStore } from "./media-send.js";
import { reconnectAll } from "./pairing.js";
import { OutboundWebhookDispatcher } from "./outbound-webhook.js";
import { Store } from "./store.js";
import { syncWebhooks } from "./webhook-migration.js";
import { createTranscriber } from "./transcribe.js";
import { createWuzapiClient } from "./wuzapi.js";

async function main() {
  const config = loadConfig();
  if (!config.databaseUrl) throw new Error("DATABASE_URL é obrigatória");
  const db = createPgDb(config.databaseUrl);
  await migrate(db, { encryptionKey: config.messageEncryptionKey });
  if (!config.redisUrl && config.nodeEnv === "production") {
    console.warn("REDIS_URL ausente: cache de mensagens ficará na memória do processo (perdido a cada restart).");
  }
  const messages = await createMessageCache(config.redisUrl);
  const mediaUploads = await createMediaUploadStore(config.redisUrl);
  const store = new Store(db, config, createWuzapiClient(config.wuzapiBaseUrl, config.wuzapiAdminToken), createTranscriber(config), messages, mediaUploads);
  const outboundWebhook = new OutboundWebhookDispatcher(store);
  const app = createApp({ config, store, mediaUploads, outboundWebhook });
  const server = createServer(app);
  server.listen(config.port, "0.0.0.0", () => {
    console.log(`wa-mcp em ${config.publicBaseUrl}`);
  });

  // Telemetria MCP: limpeza diária do mcp_call_log (retenção de 90 dias).
  let lastMcpLogPrune = 0;
  const tick = async () => {
    try {
      await syncWebhooks(store);
    } catch {
      console.error("webhooks: não foi possível sincronizar as contas. Nova tentativa automática.");
    }
    try {
      await cleanupExpiredMediaFiles();
    } catch {
      // limpeza de uploads temporários é best-effort
    }
    try {
      await store.purgeExpired();
      await store.recoverLostCache();
      if (Date.now() - lastMcpLogPrune >= 24 * 3600_000) {
        lastMcpLogPrune = Date.now();
        await store.pruneOldMcpCallLogs();
      }
      await reconnectAll(store);
    } catch (error) {
      console.error("rotina de manutenção falhou", error);
    }
  };
  void tick();
  const maintenanceTimer = setInterval(() => void tick(), 30_000);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Cancela debounce, retentativas e esperas de limite do webhook de saída antes de sair.
    outboundWebhook.stop();
    clearInterval(maintenanceTimer);
    server.closeAllConnections?.();
    server.close(() => {
      void db.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
