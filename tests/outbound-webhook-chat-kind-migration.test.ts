import { afterEach, describe, expect, it } from "vitest";
import { migrate, schemaSql, type Db } from "../src/db.js";
import { createPgliteDb } from "./pglite-db.js";

let db: Db | null = null;

afterEach(async () => {
  if (db) {
    await db.close();
    db = null;
  }
});

describe("migração de outbound_webhooks.chat_kind", () => {
  it("adiciona chat_kind com default all em tabela antiga de forma idempotente", async () => {
    db = await createPgliteDb();
    await db.exec(schemaSql());
    // Simula instalação antiga: tabela sem a coluna chat_kind.
    await db.exec("DROP TABLE IF EXISTS outbound_webhook_tags");
    await db.exec("DROP TABLE outbound_webhooks");
    await db.exec(`CREATE TABLE outbound_webhooks (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      secret_enc TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      chat_scope TEXT NOT NULL DEFAULT 'allowed',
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
      CONSTRAINT outbound_webhooks_disabled_reason_chk CHECK (
        disabled_reason IS NULL OR disabled_reason IN ('consecutive_failures')
      )
    )`);
    await db.query("INSERT INTO users (id, email) VALUES ($1, $2)", ["u-migrate", "migrate@example.com"]);
    await db.query(
      `INSERT INTO outbound_webhooks (user_id, url, secret_enc)
       VALUES ($1, $2, $3)`,
      ["u-migrate", "https://hooks.example.test/old", "segredo-cifrado"],
    );

    await migrate(db);
    await migrate(db);

    const rows = await db.query<{ chat_kind: string }>(
      "SELECT chat_kind FROM outbound_webhooks WHERE user_id = $1",
      ["u-migrate"],
    );
    expect(rows.rows[0]?.chat_kind).toBe("all");
    const constraints = await db.query<{ constraint_name: string }>(
      `SELECT constraint_name FROM information_schema.table_constraints
       WHERE table_schema = current_schema() AND table_name = 'outbound_webhooks'
         AND constraint_name = 'outbound_webhooks_chat_kind_chk'`,
    );
    expect(constraints.rows).toHaveLength(1);
    await expect(
      db.query("UPDATE outbound_webhooks SET chat_kind = 'invalid' WHERE user_id = $1", ["u-migrate"]),
    ).rejects.toThrow();
  });
});
