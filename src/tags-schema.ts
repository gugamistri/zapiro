/**
 * DDL aditivo e idempotente das tags de conversas/grupos.
 *
 * Fica separado de schema.sql porque a FK de chat_tags depende de chats.jid_hash:
 * bancos legados só ganham essa chave depois da conversão feita no meio de migrate().
 * Por isso TAGS_SCHEMA_SQL é executado no final de migrate() (src/db.ts).
 */
export const TAGS_SCHEMA_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS assistant_tags_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE outbound_webhooks ADD COLUMN IF NOT EXISTS include_tag_names BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE outbound_webhooks ADD COLUMN IF NOT EXISTS allow_assistant_tag_changes BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_normalized TEXT NOT NULL,
  color_key TEXT NOT NULL,
  color_hex TEXT,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_by_client_name TEXT,
  updated_by TEXT NOT NULL DEFAULT 'user',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tags_user_id_id_uq UNIQUE (user_id, id),
  CONSTRAINT tags_created_by_chk CHECK (created_by IN ('user', 'assistant')),
  CONSTRAINT tags_updated_by_chk CHECK (updated_by IN ('user', 'assistant')),
  CONSTRAINT tags_client_name_chk CHECK (created_by = 'assistant' OR created_by_client_name IS NULL),
  CONSTRAINT tags_color_key_chk CHECK (color_key IN (
    'slate','blue','teal','green','amber','orange','rose','violet','custom'
  )),
  CONSTRAINT tags_color_hex_chk CHECK (
    (color_key = 'custom' AND color_hex IS NOT NULL AND color_hex ~ '^#[0-9A-F]{6}$')
    OR (color_key <> 'custom' AND color_hex IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_user_name_uq ON tags (user_id, name_normalized);

CREATE TABLE IF NOT EXISTS chat_tags (
  user_id TEXT NOT NULL,
  jid_hash TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_by_client_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, jid_hash, tag_id),
  FOREIGN KEY (user_id, jid_hash) REFERENCES chats(user_id, jid_hash) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tag_id) REFERENCES tags(user_id, id) ON DELETE CASCADE,
  CONSTRAINT chat_tags_created_by_chk CHECK (created_by IN ('user', 'assistant')),
  CONSTRAINT chat_tags_client_name_chk CHECK (created_by = 'assistant' OR created_by_client_name IS NULL)
);
CREATE INDEX IF NOT EXISTS chat_tags_user_tag_idx ON chat_tags (user_id, tag_id);

CREATE TABLE IF NOT EXISTS chat_tag_aliases (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  jid_hash TEXT NOT NULL,
  alias_jid_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, jid_hash, alias_jid_hash),
  CHECK (jid_hash <> alias_jid_hash)
);

CREATE TABLE IF NOT EXISTS outbound_webhook_tags (
  user_id TEXT NOT NULL REFERENCES outbound_webhooks(user_id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL,
  PRIMARY KEY (user_id, tag_id),
  FOREIGN KEY (user_id, tag_id) REFERENCES tags(user_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS outbound_webhook_tags_user_tag_idx ON outbound_webhook_tags (user_id, tag_id);

-- Última alteração do assistente, inclusive remoções; só metadados genéricos.
CREATE TABLE IF NOT EXISTS assistant_tag_activity (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  changed_count INTEGER NOT NULL,
  client_name TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (action IN ('create','rename','recolor','delete','assign','remove','update_links'))
);
`;
