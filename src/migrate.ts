import { loadConfig } from "./config.js";
import { createPgDb, migrate } from "./db.js";

const config = loadConfig();
if (!config.databaseUrl) throw new Error("DATABASE_URL é obrigatória");
const db = createPgDb(config.databaseUrl);
await migrate(db, { encryptionKey: config.messageEncryptionKey });
await db.close();
console.log("schema ok");
