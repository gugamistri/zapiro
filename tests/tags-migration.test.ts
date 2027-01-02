import { afterEach, describe, expect, it } from "vitest";
import { migrate, schemaSql, type Db } from "../src/db.js";
import { keyedHash, encryptText } from "../src/crypto.js";
import { createPgliteDb } from "./pglite-db.js";

const KEY = Buffer.from("a".repeat(64), "hex");

let db: Db | null = null;

afterEach(async () => {
  if (db) {
    await db.close();
    db = null;
  }
});

async function tableNames(): Promise<string[]> {
  const result = await db!.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  return result.rows.map((row) => row.table_name);
}

async function columns(table: string): Promise<string[]> {
  const result = await db!.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY column_name",
    [table],
  );
  return result.rows.map((row) => row.column_name);
}

describe("migração das tabelas de tags", () => {
  it("cria schema aditivo em banco novo, é idempotente e aplica constraints/índices", async () => {
    db = await createPgliteDb();
    await migrate(db);
    await migrate(db);

    const tables = await tableNames();
    for (const expected of [
      "tags",
      "chat_tags",
      "chat_tag_aliases",
      "outbound_webhook_tags",
      "assistant_tag_activity",
    ]) {
      expect(tables).toContain(expected);
    }
    expect(await columns("users")).toContain("assistant_tags_enabled");
    expect(await columns("outbound_webhooks")).toEqual(
      expect.arrayContaining(["include_tag_names", "allow_assistant_tag_changes"]),
    );

    await db.query("INSERT INTO users (id, email) VALUES ('u1', 'u1@example.com'), ('u2', 'u2@example.com')");
    const user1 = await db.query<{ assistant_tags_enabled: boolean }>(
      "SELECT assistant_tags_enabled FROM users WHERE id = 'u1'",
    );
    expect(user1.rows[0]?.assistant_tags_enabled).toBe(true);

    const webhook = await db.query<{ include_tag_names: boolean; allow_assistant_tag_changes: boolean }>(
      "SELECT include_tag_names, allow_assistant_tag_changes FROM outbound_webhooks WHERE user_id = 'u1'",
    );
    expect(webhook.rows).toHaveLength(0);

    await db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ('u1', 'https://hooks.example.test/a', 'segredo')",
    );
    const defaults = await db.query<{ include_tag_names: boolean; allow_assistant_tag_changes: boolean }>(
      "SELECT include_tag_names, allow_assistant_tag_changes FROM outbound_webhooks WHERE user_id = 'u1'",
    );
    expect(defaults.rows[0]).toEqual({ include_tag_names: false, allow_assistant_tag_changes: false });

    await db.query(
      "INSERT INTO chats (user_id, jid_hash, jid_enc, is_group, permission) VALUES ('u1', 'chat-u1', 'enc', FALSE, 'read'), ('u2', 'chat-u2', 'enc', FALSE, 'read')",
    );

    // Cor personalizada exige hex maiúsculo #RRGGBB; paleta não aceita hex.
    await expect(
      db.query(
        "INSERT INTO tags (id, user_id, name, name_normalized, color_key) VALUES ('t-bad-custom', 'u1', 'A', 'a', 'custom')",
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "INSERT INTO tags (id, user_id, name, name_normalized, color_key, color_hex) VALUES ('t-bad-lower', 'u1', 'B', 'b', 'custom', '#abcdef')",
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "INSERT INTO tags (id, user_id, name, name_normalized, color_key, color_hex) VALUES ('t-bad-palette', 'u1', 'C', 'c', 'slate', '#ABCDEF')",
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "INSERT INTO tags (id, user_id, name, name_normalized, color_key) VALUES ('t-bad-key', 'u1', 'D', 'd', 'pink')",
      ),
    ).rejects.toThrow();
    await db.query(
      "INSERT INTO tags (id, user_id, name, name_normalized, color_key, color_hex) VALUES ('t-ok', 'u1', 'Família', 'família', 'custom', '#ABCDEF')",
    );
    await expect(
      db.query(
        "INSERT INTO tags (id, user_id, name, name_normalized, color_key) VALUES ('t-dup', 'u1', 'FAMÍLIA', 'família', 'slate')",
      ),
    ).rejects.toThrow();
    // Mesmo nome normalizado em outra conta é permitido.
    await db.query(
      "INSERT INTO tags (id, user_id, name, name_normalized, color_key) VALUES ('t-u2', 'u2', 'Família', 'família', 'slate')",
    );

    // FKs compostas impedem vínculo entre contas diferentes.
    await expect(
      db.query("INSERT INTO chat_tags (user_id, jid_hash, tag_id) VALUES ('u1', 'chat-u1', 't-u2')"),
    ).rejects.toThrow();
    await expect(
      db.query("INSERT INTO chat_tags (user_id, jid_hash, tag_id) VALUES ('u2', 'chat-u2', 't-ok')"),
    ).rejects.toThrow();
    await expect(
      db.query("INSERT INTO chat_tags (user_id, jid_hash, tag_id) VALUES ('u2', 'chat-u1', 't-ok')"),
    ).rejects.toThrow();
    await expect(
      db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ('u1', 't-u2')"),
    ).rejects.toThrow();
    await db.query("INSERT INTO chat_tags (user_id, jid_hash, tag_id) VALUES ('u1', 'chat-u1', 't-ok')");
    await db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ('u1', 't-ok')");

    // CHECK de aliases e atividade.
    await expect(
      db.query("INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash) VALUES ('u1', 'x', 'x')"),
    ).rejects.toThrow();
    await expect(
      db.query(
        "INSERT INTO assistant_tag_activity (user_id, action, changed_count) VALUES ('u1', 'invalid', 1)",
      ),
    ).rejects.toThrow();

    // ON DELETE RESTRICT de outbound_webhook_tags impede apagar tag filtrada.
    await expect(db.query("DELETE FROM tags WHERE user_id = 'u1' AND id = 't-ok'")).rejects.toThrow();
    await db.query("DELETE FROM outbound_webhook_tags WHERE user_id = 'u1'");
    await db.query("DELETE FROM tags WHERE user_id = 'u1' AND id = 't-ok'");
    const remainingLinks = await db.query("SELECT 1 FROM chat_tags WHERE user_id = 'u1'");
    expect(remainingLinks.rows).toHaveLength(0);

    const indexes = await db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname",
    );
    const indexNames = indexes.rows.map((row) => row.indexname);
    expect(indexNames).toContain("tags_user_name_uq");
    expect(indexNames).toContain("chat_tags_user_tag_idx");
    expect(indexNames).toContain("outbound_webhook_tags_user_tag_idx");
  });

  it("converte banco legado com chats.jid antes das FKs de tags e preserva os dados", async () => {
    db = await createPgliteDb();
    await db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, clerk_user_id TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'except_blocked', retention_days INTEGER NOT NULL DEFAULT 7,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE wa_accounts (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, phone TEXT,
        wuzapi_user_id TEXT, wuzapi_token_enc TEXT NOT NULL, webhook_secret_hash TEXT NOT NULL, status TEXT NOT NULL,
        jid TEXT, pairing_code TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE chats (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, jid TEXT NOT NULL, name TEXT,
        is_group BOOLEAN NOT NULL, permission TEXT NOT NULL DEFAULT 'read', last_message_at TIMESTAMPTZ,
        preview_enc TEXT, message_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, jid));
      CREATE TABLE send_log (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT NOT NULL, content_hash TEXT NOT NULL, sent_at TIMESTAMPTZ NOT NULL);
    `);
    const jid = "5511912345678@s.whatsapp.net";
    await db.query("INSERT INTO users (id, email, retention_days) VALUES ('u-legado', 'legado@example.com', 30)");
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone, wuzapi_token_enc, webhook_secret_hash, status, jid) VALUES ('u-legado', '5511977776666', 'tok', 'wh', 'connected', '5511977776666@s.whatsapp.net')",
    );
    await db.query(
      "INSERT INTO chats (user_id, jid, name, is_group, permission, preview_enc, message_count) VALUES ('u-legado', $1, 'Lia', FALSE, 'reply', 'v1.previa', 3)",
      [jid],
    );
    await db.query(
      "INSERT INTO send_log (id, user_id, chat_jid, content_hash, sent_at) VALUES ('s1', 'u-legado', $1, 'h', NOW())",
      [jid],
    );

    await expect(migrate(db)).rejects.toThrow(/MESSAGE_ENCRYPTION_KEY/);
    await migrate(db, { encryptionKey: KEY });
    await migrate(db, { encryptionKey: KEY });

    const hash = keyedHash(KEY, "jid", jid);
    const chat = await db.query<{ jid_hash: string; jid_enc: string; name: string; permission: string }>(
      "SELECT jid_hash, jid_enc, name, permission FROM chats WHERE user_id = 'u-legado'",
    );
    expect(chat.rows).toHaveLength(1);
    expect(chat.rows[0]?.jid_hash).toBe(hash);
    expect(chat.rows[0]?.name).toBe("Lia");
    expect(chat.rows[0]?.permission).toBe("reply");
    expect((await columns("users")).includes("assistant_tags_enabled")).toBe(true);
    expect((await tableNames()).includes("tags")).toBe(true);

    await db.query(
      "INSERT INTO tags (id, user_id, name, name_normalized, color_key) VALUES ('tag-1', 'u-legado', 'Família', 'família', 'rose')",
    );
    await db.query("INSERT INTO chat_tags (user_id, jid_hash, tag_id) VALUES ('u-legado', $1, 'tag-1')", [hash]);
    const tagsDump = JSON.stringify((await db.query("SELECT * FROM chat_tags")).rows);
    expect(tagsDump).not.toContain("5511912345678");
    expect(tagsDump).toContain(hash);

    // A tabela legada de webhook também precisa das colunas novas sem perder dados.
    await db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ('u-legado', 'https://hooks.example.test/old', $1)",
      [encryptText(KEY, "segredo")],
    );
    await migrate(db, { encryptionKey: KEY });
    const webhook = await db.query<{ chat_kind: string; include_tag_names: boolean; allow_assistant_tag_changes: boolean }>(
      "SELECT chat_kind, include_tag_names, allow_assistant_tag_changes FROM outbound_webhooks WHERE user_id = 'u-legado'",
    );
    expect(webhook.rows[0]).toEqual({
      chat_kind: "all",
      include_tag_names: false,
      allow_assistant_tag_changes: false,
    });
  });

  it("schemaSql() antigo continua compatível até migrate() rodar", async () => {
    db = await createPgliteDb();
    await db.exec(schemaSql());
    const tablesBefore = await tableNames();
    expect(tablesBefore).not.toContain("tags");
    await migrate(db);
    expect(await tableNames()).toContain("tags");
  });
});
