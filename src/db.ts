import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { RETENTION_HOUR_OPTIONS } from "./config.js";
import { encryptText, keyedHash } from "./crypto.js";
import { TAGS_SCHEMA_SQL } from "./tags-schema.js";

export interface QueryResult<T> {
  rows: T[];
}

export interface DbTransaction {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export interface Db extends DbTransaction {
  /** Executa fn numa única conexão, com BEGIN/COMMIT/ROLLBACK. */
  transaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function schemaSql(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "schema.sql"), join(here, "..", "src", "schema.sql")];
  for (const path of candidates) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      // try next
    }
  }
  throw new Error("schema.sql não encontrado");
}

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const result = await db.query<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return Number(result.rows[0]?.n ?? 0) > 0;
}

export interface MigrateOptions {
  /**
   * Necessária para converter instalações antigas: recalcula phone_hash/jid_hash e
   * criptografa phone/jid que estavam em texto claro. Sem ela, a migração aborta
   * antes de apagar qualquer coluna legada.
   */
  encryptionKey?: Buffer;
}

/**
 * Migração idempotente. Além do schema, converte bancos antigos:
 * - apaga a tabela `messages` e `chats.preview_enc`/`message_count` (mensagens agora só no cache em memória);
 * - troca `wa_accounts.phone`/`jid` por `phone_hash` + `phone_enc`;
 * - troca `chats.jid` por `jid_hash` + `jid_enc` (preservando permissões);
 * - troca `send_log.chat_jid` por `jid_hash`;
 * - adiciona `users.retention_hours` (1, 6, 24, 72, 120 ou 168; padrão 24);
 * - adiciona `chats.sync_anchor_enc` (referência técnica cifrada para pedir histórico; nunca conteúdo);
 * - adiciona `pending_sync_anchors` para âncoras que chegaram antes de a conversa existir;
 * - adiciona `outbound_webhooks.chat_kind` (padrão `all`) e sua constraint de forma aditiva.
 */
export async function migrate(db: Db, options: MigrateOptions = {}): Promise<void> {
  await db.exec(schemaSql());
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS clerk_user_id TEXT");
  await db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS users_clerk_user_id_uq ON users (clerk_user_id) WHERE clerk_user_id IS NOT NULL",
  );
  await db.exec("DROP TABLE IF EXISTS login_challenges");
  await db.exec("DROP TABLE IF EXISTS web_sessions");
  // Alinha os defaults de instalações antigas com o schema atual (CREATE TABLE
  // IF NOT EXISTS não altera tabelas já existentes). Não toca em nenhum dado.
  await db.exec("ALTER TABLE users ALTER COLUMN permission_mode SET DEFAULT 'except_blocked'");
  await db.exec("ALTER TABLE chats ALTER COLUMN permission SET DEFAULT 'read'");

  // Mensagens deixam de existir no Postgres (passam para o cache efêmero em memória).
  await db.exec("DROP TABLE IF EXISTS messages");
  await db.exec("ALTER TABLE chats DROP COLUMN IF EXISTS preview_enc");
  await db.exec("ALTER TABLE chats DROP COLUMN IF EXISTS message_count");
  // Referência técnica cifrada para pedir histórico (id, direção e horário; nunca conteúdo).
  // Aditiva e idempotente; instalações existentes começam sem âncora persistida.
  await db.exec("ALTER TABLE chats ADD COLUMN IF NOT EXISTS sync_anchor_enc TEXT");
  await db.exec(`CREATE TABLE IF NOT EXISTS pending_sync_anchors (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_hash TEXT NOT NULL,
    anchor_enc TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, chat_hash)
  )`);
  await db.exec("CREATE INDEX IF NOT EXISTS pending_sync_anchors_updated_idx ON pending_sync_anchors (updated_at)");
  await db.exec("DELETE FROM pending_sync_anchors WHERE updated_at < NOW() - INTERVAL '30 days'");

  // Retenção em horas (1, 6, 24, 72 = 3 dias, 120 = 5 dias ou 168 = 7 dias).
  // Usuários existentes não são alargados: valores antigos em dias continuam sem
  // conversão (padrão 24h).
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS retention_hours INTEGER NOT NULL DEFAULT 24");
  await db.exec(
    `UPDATE users SET retention_hours = 24 WHERE retention_hours NOT IN (${RETENTION_HOUR_OPTIONS.join(", ")})`,
  );

  const legacyAccountsPhone = await hasColumn(db, "wa_accounts", "phone");
  const legacyAccountsJid = await hasColumn(db, "wa_accounts", "jid");
  const legacyChatsJid = await hasColumn(db, "chats", "jid");
  const legacySendLogJid = await hasColumn(db, "send_log", "chat_jid");
  const key = options.encryptionKey;

  if ((legacyAccountsPhone || legacyChatsJid || legacySendLogJid) && !key) {
    throw new Error("Migração de privacidade precisa da MESSAGE_ENCRYPTION_KEY para proteger telefones existentes");
  }

  // wa_accounts: telefone em texto claro -> hash + criptografado.
  await db.exec("ALTER TABLE wa_accounts ADD COLUMN IF NOT EXISTS phone_hash TEXT");
  await db.exec("ALTER TABLE wa_accounts ADD COLUMN IF NOT EXISTS phone_enc TEXT");
  if (legacyAccountsPhone && key) {
    const rows = await db.query<{ user_id: string; phone: string | null; jid: string | null }>(
      legacyAccountsJid
        ? "SELECT user_id, phone, jid FROM wa_accounts WHERE phone IS NOT NULL OR jid IS NOT NULL"
        : "SELECT user_id, phone, NULL AS jid FROM wa_accounts WHERE phone IS NOT NULL",
    );
    for (const row of rows.rows) {
      const phone = row.phone ?? (row.jid ? row.jid.replace(/@.+$/, "").replace(/:.*$/, "") : null);
      if (!phone) continue;
      await db.query(
        "UPDATE wa_accounts SET phone_hash = $2, phone_enc = $3 WHERE user_id = $1 AND phone_hash IS NULL",
        [row.user_id, keyedHash(key, "phone", phone), encryptText(key, phone)],
      );
    }
    await db.exec("DROP INDEX IF EXISTS wa_accounts_phone_uq");
    await db.exec("ALTER TABLE wa_accounts DROP COLUMN IF EXISTS phone");
  }
  if (legacyAccountsJid) {
    await db.exec("ALTER TABLE wa_accounts DROP COLUMN IF EXISTS jid");
  }
  await db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS wa_accounts_phone_hash_uq ON wa_accounts (phone_hash) WHERE phone_hash IS NOT NULL",
  );

  // chats: JID em texto claro -> jid_hash (PK) + jid_enc.
  await db.exec("ALTER TABLE chats ADD COLUMN IF NOT EXISTS jid_hash TEXT");
  await db.exec("ALTER TABLE chats ADD COLUMN IF NOT EXISTS jid_enc TEXT");
  if (legacyChatsJid && key) {
    const rows = await db.query<{ user_id: string; jid: string }>(
      "SELECT user_id, jid FROM chats WHERE jid_hash IS NULL OR jid_enc IS NULL",
    );
    for (const row of rows.rows) {
      await db.query("UPDATE chats SET jid_hash = $3, jid_enc = $4 WHERE user_id = $1 AND jid = $2", [
        row.user_id,
        row.jid,
        keyedHash(key, "jid", row.jid),
        encryptText(key, row.jid),
      ]);
    }
    await db.exec("ALTER TABLE chats DROP CONSTRAINT IF EXISTS chats_pkey");
    await db.exec("ALTER TABLE chats DROP COLUMN IF EXISTS jid");
    await db.exec("ALTER TABLE chats ALTER COLUMN jid_hash SET NOT NULL");
    await db.exec("ALTER TABLE chats ALTER COLUMN jid_enc SET NOT NULL");
    await db.exec("ALTER TABLE chats ADD PRIMARY KEY (user_id, jid_hash)");
  }

  // send_log: chat_jid em texto claro -> jid_hash.
  await db.exec("ALTER TABLE send_log ADD COLUMN IF NOT EXISTS jid_hash TEXT");
  if (legacySendLogJid && key) {
    const rows = await db.query<{ id: string; chat_jid: string }>("SELECT id, chat_jid FROM send_log WHERE jid_hash IS NULL");
    for (const row of rows.rows) {
      await db.query("UPDATE send_log SET jid_hash = $2 WHERE id = $1", [row.id, keyedHash(key, "jid", row.chat_jid)]);
    }
    await db.exec("ALTER TABLE send_log DROP COLUMN IF EXISTS chat_jid");
    await db.exec("DELETE FROM send_log WHERE jid_hash IS NULL");
    await db.exec("ALTER TABLE send_log ALTER COLUMN jid_hash SET NOT NULL");
  }

  // Nomes que são só um telefone (PushName ausente) deixam de ficar em texto claro.
  const named = await db.query<{ user_id: string; jid_hash: string; name: string | null }>(
    "SELECT user_id, jid_hash, name FROM chats WHERE name IS NOT NULL",
  );
  for (const row of named.rows) {
    const raw = (row.name ?? "").trim();
    if (/^[+\d][\d\s().-]*$/.test(raw) && raw.replace(/\D/g, "").length >= 8) {
      await db.query("UPDATE chats SET name = NULL WHERE user_id = $1 AND jid_hash = $2", [row.user_id, row.jid_hash]);
    }
  }

  // Webhook de saída sem conteúdo: DDL aditivo e idempotente também para instalações
  // já existentes, porque CREATE TABLE IF NOT EXISTS do schema não altera bancos antigos.
  await db.exec(`CREATE TABLE IF NOT EXISTS outbound_webhooks (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    chat_scope TEXT NOT NULL DEFAULT 'allowed',
    chat_kind TEXT NOT NULL DEFAULT 'all',
    mentions_only BOOLEAN NOT NULL DEFAULT FALSE,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    disabled_reason TEXT,
    disabled_at TIMESTAMPTZ,
    last_delivery_at TIMESTAMPTZ,
    last_delivery_ok BOOLEAN,
    last_http_status INTEGER,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT outbound_webhooks_chat_scope_chk CHECK (chat_scope IN ('allowed', 'reply')),
    CONSTRAINT outbound_webhooks_chat_kind_chk CHECK (chat_kind IN ('all', 'contacts', 'groups')),
    CONSTRAINT outbound_webhooks_disabled_reason_chk CHECK (
      disabled_reason IS NULL OR disabled_reason IN ('consecutive_failures')
    )
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    ok BOOLEAN NOT NULL,
    http_status INTEGER,
    error_summary TEXT,
    attempt_count INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT outbound_webhook_deliveries_event_chk CHECK (event IN ('message.received', 'webhook.test'))
  )`);
  await db.exec(
    "CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_user_created_idx ON outbound_webhook_deliveries (user_id, created_at DESC)",
  );
  // Tipo de conversa do webhook: aditivo e idempotente. Webhooks existentes
  // recebem 'all' e continuam avisando contatos individuais e grupos.
  await db.exec(
    "ALTER TABLE outbound_webhooks ADD COLUMN IF NOT EXISTS chat_kind TEXT NOT NULL DEFAULT 'all'",
  );
  const chatKindConstraint = await db.query<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM information_schema.table_constraints
     WHERE table_schema = current_schema() AND table_name = 'outbound_webhooks'
       AND constraint_name = 'outbound_webhooks_chat_kind_chk'`,
  );
  if (Number(chatKindConstraint.rows[0]?.n ?? 0) === 0) {
    await db.exec(
      "ALTER TABLE outbound_webhooks ADD CONSTRAINT outbound_webhooks_chat_kind_chk CHECK (chat_kind IN ('all', 'contacts', 'groups'))",
    );
  }

  // Coluna antiga de retenção em dias não é mais usada.
  if (await hasColumn(db, "users", "retention_days")) {
    await db.exec("ALTER TABLE users DROP COLUMN IF EXISTS retention_days");
  }

  // Tags de conversas/grupos: DDL aditivo e idempotente, executado só depois da
  // conversão de chats.jid -> jid_hash porque chat_tags referencia (user_id, jid_hash).
  await db.exec(TAGS_SCHEMA_SQL);
}

export function createPgDb(databaseUrl: string): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return { rows: result.rows as T[] };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: DbTransaction) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({
          async query<R>(sql: string, params: unknown[] = []) {
            const queryResult = await client.query(sql, params);
            return { rows: queryResult.rows as R[] };
          },
          async exec(sql: string) {
            await client.query(sql);
          },
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // O erro original é o que importa.
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}
