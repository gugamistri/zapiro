CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  clerk_user_id TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'except_blocked',
  retention_days INTEGER NOT NULL DEFAULT 7,
  -- Retenção do cache efêmero de mensagens, em horas (1, 6, 24, 72 = 3 dias, 120 = 5 dias ou 168 = 7 dias).
  retention_hours INTEGER NOT NULL DEFAULT 24,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_clerk_user_id_uq
  ON users (clerk_user_id)
  WHERE clerk_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wa_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  -- Telefone nunca em texto claro: HMAC-SHA256 (unicidade) + AES-256-GCM (exibição mascarada).
  phone_hash TEXT,
  phone_enc TEXT,
  wuzapi_user_id TEXT,
  wuzapi_token_enc TEXT NOT NULL,
  -- hmac-v1:<identificador opaco>; a chave HMAC é derivada da MESSAGE_ENCRYPTION_KEY.
  -- Valores antigos são hashes SHA-256 do segredo na URL e migram na inicialização.
  webhook_secret_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  pairing_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chats (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- JID (telefone) nunca em texto claro: HMAC-SHA256 como chave + AES-256-GCM para uso em memória.
  jid_hash TEXT NOT NULL,
  jid_enc TEXT NOT NULL,
  name TEXT,
  is_group BOOLEAN NOT NULL,
  permission TEXT NOT NULL DEFAULT 'read',
  last_message_at TIMESTAMPTZ,
  -- Referência técnica cifrada para pedir histórico sob demanda (id, direção e horário; nunca conteúdo).
  sync_anchor_enc TEXT,
  PRIMARY KEY (user_id, jid_hash)
);

-- Paginação por aba: escopo (individuais/grupos) ordenado por recência.
CREATE INDEX IF NOT EXISTS chats_user_group_recent_idx ON chats (user_id, is_group, last_message_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS chats_user_recent_idx ON chats (user_id, last_message_at DESC NULLS LAST);

-- O conteúdo das mensagens NÃO fica no Postgres: vive só no cache efêmero em memória (Redis), ver src/message-cache.ts.
-- No Postgres fica apenas a referência técnica cifrada da âncora de sincronização (chats.sync_anchor_enc).

-- Âncoras técnicas que chegaram antes de a linha da conversa existir (ex.: HistorySync antes da
-- importação de contatos). Mesmo payload cifrado de chats.sync_anchor_enc; aplicadas quando a
-- conversa é criada e apagadas ao bloquear/revogar ou em "Desconectar e apagar tudo".
CREATE TABLE IF NOT EXISTS pending_sync_anchors (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_hash TEXT NOT NULL,
  anchor_enc TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, chat_hash)
);

CREATE INDEX IF NOT EXISTS pending_sync_anchors_updated_idx ON pending_sync_anchors (updated_at);

CREATE TABLE IF NOT EXISTS send_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  jid_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS send_log_window_idx ON send_log (user_id, content_hash, sent_at);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT,
  scope TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  refresh_hash TEXT UNIQUE,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  refresh_expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

-- Telemetria operacional das chamadas MCP: só metadados, nunca conteúdo de mensagens,
-- texto buscado, nomes, telefones, JIDs ou mensagens de erro brutas.
CREATE TABLE IF NOT EXISTS mcp_call_log (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT,
  client_name TEXT,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT,
  latency_ms INTEGER NOT NULL,
  result_count INTEGER,
  is_group BOOLEAN,
  retention_hours INTEGER,
  sync_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS mcp_call_log_created_idx ON mcp_call_log (created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_call_log_user_created_idx ON mcp_call_log (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_call_log_tool_created_idx ON mcp_call_log (tool_name, created_at DESC);

-- Feedback enviado pelo usuário (painel) ou pelo assistente (tool send_feedback):
-- só e-mail da conta, texto curto e metadados de origem. Nunca conteúdo de conversas.
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  text TEXT NOT NULL,
  sentiment TEXT,
  source TEXT NOT NULL,
  client_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS feedback_user_created_idx ON feedback (user_id, created_at);

-- Webhook de saída sem conteúdo: configuração por conta e metadados das entregas.
-- Nunca guarda chat_id, nome de conversa, telefone, payload, corpo de resposta nem segredo em claro.
CREATE TABLE IF NOT EXISTS outbound_webhooks (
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
);

CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  http_status INTEGER,
  error_summary TEXT,
  attempt_count INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT outbound_webhook_deliveries_event_chk CHECK (event IN ('message.received', 'webhook.test'))
);

CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_user_created_idx
  ON outbound_webhook_deliveries (user_id, created_at DESC);

-- As tabelas de tags de conversas/grupos (tags, chat_tags, chat_tag_aliases,
-- outbound_webhook_tags e assistant_tag_activity), bem como as colunas aditivas
-- de users/outbound_webhooks, ficam em src/tags-schema.ts e são aplicadas no
-- final de migrate() (src/db.ts), depois da conversão de chats.jid -> jid_hash.
