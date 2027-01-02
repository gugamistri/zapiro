# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately through **GitHub Security Advisories**: open the [Security tab](https://github.com/gugamistri/zapiro/security) of this repository and select **Report a vulnerability**. Do not open a public issue, and do not include real WhatsApp messages, phone numbers, credentials, or other personal data in your report.

Please include the affected version or commit, a description of the impact, and the steps needed to reproduce the issue on a local instance. We aim to acknowledge reports within 5 business days and to coordinate a fix and disclosure timeline with the reporter. Please give us a reasonable opportunity to release a fix before disclosing details publicly.

## Supported versions

Security fixes are provided for the latest version on the `main` branch. Self-hosted operators are responsible for updating their own deployments.

## Scope

Security research should be performed on your own local or self-hosted instance. **Testing, scanning, or probing the hosted service at [zapiro.app](https://zapiro.app), or any other instance you do not operate, is explicitly out of scope and is not authorized.**

## Webhook de saída (SSRF, DNS rebinding e privacidade)

O webhook de saída é opt-in por conta e só pode ser criado/alterado no painel autenticado com proteção CSRF. O receptor precisa ser um endereço HTTPS público: `http://`, credenciais na URL, `localhost`, nomes locais/internos e IPs privados, reservados, loopback, link-local, multicast, IPv4-mapped (`::ffff:...`) e IPv6 com zona são recusados tanto ao salvar quanto imediatamente antes de cada envio, retentativa e teste. Qualquer endereço devolvido pelo DNS que esteja nessas faixas recusa a URL inteira; o envio resolve o DNS de novo e conecta usando um lookup fixo nos IPs validados, o que mitiga DNS rebinding. A conexão usa `https.request` sem seguir redirecionamentos (HTTP 3xx conta como falha), com timeout de 5 segundos, e o corpo da resposta do receptor não é lido além de um teto curto e nunca é gravado. O segredo é gerado com 32 bytes aleatórios (`whsec_`), fica guardado só criptografado com AES-256-GCM e é exibido uma única vez; a assinatura HMAC-SHA256 usa `timingSafeEqual` na verificação do receptor. O payload não contém conteúdo de mensagem, mídia, telefone ou JID do remetente, e o banco não guarda `chat_id`, nome de conversa, payload, corpo de resposta nem segredo em claro. O wipe (“Desconectar e apagar tudo”) cancela entregas pendentes e remove a configuração e o histórico; revogar um agente OAuth não remove o webhook, que pertence à conta.

## Threat model

### What Zapiro protects

- **Tenant isolation:** user data is isolated by `user_id` in the database, and message cache keys are scoped to each user.
- **Restrictive sending defaults:** new chats are read-only, and sending is blocked until the user enables it for a specific chat. Users can also block chats entirely or use an allowlist mode.
- **Sending guardrails:** messages and media can only be sent to existing chats that the user has enabled for sending (“Ler e enviar”). The same normalized message can be sent to at most 5 distinct recipients within 24 hours (by default). For media, the same final file (SHA-256) can go to at most 5 chats in 24 hours, with per-user limits of 10 media sends per hour and 30 per day. Only images (JPEG/PNG/WebP, up to 5 MB before and after re-encoding) and PDFs (up to 10 MB) are accepted; magic bytes are verified and declared MIME types are not trusted. These limits reduce, but do not eliminate, the risk of WhatsApp restrictions or bans.
- **Outgoing media privacy:** outgoing images and PDFs are not stored in the database or message cache. Images are re-encoded in temporary memory to remove EXIF/GPS metadata (WebP is sent as JPEG) and the buffers are zeroed afterwards; PDFs are passed through without conversion. Out-of-band MCP uploads exist only in tmpfs (`/tmp/zapiro-media/uploads`), use HMAC-signed single-use tokens, and are unlinked in a `finally` block or by a 15-minute cleanup. Logs contain only operational metadata and content hashes (`media:<sha256>`), never file bytes, base64, upload tokens, or request state. WuzAPI also uses a dedicated tmpfs (`/tmp/wuzapi-media`).
- **Permission control:** no MCP tool can change chat permissions. Only the signed-in user can do so in the dashboard.
- **Authorized MCP access:** OAuth 2.1 with PKCE S256, exact redirect URI validation, single-use authorization codes, rate limiting, and CSRF protection for cookie-authenticated actions.
- **Memory-only message cache:** message content is encrypted with AES-256-GCM and stored only in Redis with a TTL of 1 hour, 6 hours, 24 hours, 3 days (72 hours), 5 days (120 hours), or 7 days (168 hours; 24 hours by default). Longer retention keeps more message content in the temporary memory cache. The included Redis configuration disables RDB snapshots and AOF persistence and caps Redis memory at 512 MB with `allkeys-lru` eviction; if retentions above 24h (3, 5, or 7 days) are common, raise the Redis memory limit to 1 GB before around 50 active users. Audio is downloaded on demand for transcription and discarded afterwards. To allow history sync after the cache expires, the app database stores only an encrypted technical reference (message ID, direction, timestamp, and sender identifier, never content) of the latest message per allowed chat; it is cleared when a chat is blocked and on full wipe, and blocked chats never keep it. If a message arrives before its chat row exists, the same encrypted reference is kept in a pending table, applied when the chat is created, removed when the chat is blocked or the message is revoked, deleted on full wipe, and pruned after 30 days. Pending requests for unavailable messages keep only request IDs and chat/message metadata in temporary process memory (60-second TTL, per-message deduplication, and an hourly limit); a message older than retention is stored encrypted for 1 hour only when it matches a pending request and the chat (and aliases) is still allowed at arrival, and erased messages are not restored.
- **Protected identifiers:** WhatsApp phone numbers and JIDs are stored in the application database using AES-256-GCM encryption and HMAC-SHA256 lookup hashes.
- **Outbound webhook sem conteúdo (opcional):** por conta, configurado só no painel autenticado. O payload leva apenas metadados sem conteúdo (`account_ref` opaco, `chat_id` no formato JID das tools, `chat_name`, `is_group`, contagem, horários e `mentions_me`) e nunca texto, legenda, mídia, telefone/JID do remetente ou e-mail. `chat_id` e `chat_name` são dados pessoais enviados somente à URL HTTPS pública cadastrada pelo usuário; o payload e o corpo da resposta não são gravados. O segredo `whsec_` (32 bytes aleatórios) fica apenas criptografado (AES-256-GCM), aparece uma única vez e é validado com HMAC-SHA256 (`v1=` de `timestamp` + ponto + corpo bruto) em janela de replay de 300 s. Antes de salvar e de cada tentativa, a URL é revalidada com HTTPS obrigatório, sem usuário/senha, sem host local/interno e com bloqueio de IP loopback, privado, reservado, link-local, multicast, IPv4-mapped e IPv6 com zona; o DNS é resolvido de novo e a conexão usa lookup preso aos IPs validados (proteção contra DNS rebinding), sem seguir redirecionamentos (3xx é falha), com timeout de 5 s. O histórico guarda no máximo 20 entregas; “Desconectar e apagar tudo” cancela debounce/retentativas e apaga as duas tabelas do webhook.

### Residual risks and trust boundaries

Zapiro is not end-to-end encrypted with respect to the server operator or the AI assistant you connect.

- **Server operator:** anyone with root access to the host of a hosted instance can inspect server memory, environment variables, and encryption keys, and can access WhatsApp sessions. If you do not want to trust a hosting operator, you can self-host Zapiro on infrastructure you control.
- **Persistent metadata:** the application database stores account emails, chat names, permissions, encrypted identifiers, encrypted technical sync references (message ID, direction, timestamp, and sender identifier only, never content) for allowed chats, sending records, and MCP call metadata. WuzAPI persists WhatsApp session keys and contact data. Message content is never stored in the application database; memory-only storage applies to the message cache, not to all service data.
- **AI assistants:** content returned by MCP tools is sent to the AI assistant you connect and is subject to that provider's policies and retention. A connected assistant can send an image or PDF only in chats where the user enabled “Ler e enviar”, and only after confirmation; received media remains untrusted content and may contain prompt-injection attempts.
- **Authentication provider:** Clerk processes account sign-in data.
- **External transcription:** if you enable Deepgram or OpenAI, audio messages are sent to the selected provider for transcription. Transcription is disabled by default.
- **Prompt injection:** incoming WhatsApp messages in chats available to an assistant may contain malicious instructions. Treat message content as untrusted data, grant sending permission only where necessary, and review actions taken by your assistant.
- **Operating system and infrastructure:** memory may be written to disk by host swap, core dumps, or snapshots. Redis eviction or restarts can also remove cached messages earlier than their TTL.
- **Unofficial WhatsApp API:** the connection depends on WuzAPI and WhatsApp behavior, and accounts may still be restricted or banned.

## Self-hosting security checklist

- [ ] Serve the app over **HTTPS** using a reverse proxy such as Caddy or Nginx, and set `PUBLIC_BASE_URL` to your HTTPS origin.
- [ ] **Block `/webhooks/wuzapi` from the public internet** at the reverse proxy. WuzAPI calls this endpoint over the internal Docker network. The URL contains only a non-secret account identifier.
- [ ] Set `WUZAPI_GLOBAL_ENCRYPTION_KEY` to exactly 32 characters. The app automatically configures a separate HMAC-SHA256 key for each account and requires a valid signature on every webhook.
- [ ] Generate unique random secrets of **at least 32 bytes** for passwords, tokens, and keys, following the formats in [`.env.example`](.env.example). Restrict access to `.env` and never commit it.
- [ ] Keep **PostgreSQL, Redis, and WuzAPI internal**. Do not publish their ports to the host or the internet.
- [ ] Keep the app and WuzAPI media tmpfs mounts (`/tmp/zapiro-media` and `/tmp/wuzapi-media`) small and without a backing disk volume; they hold only transient upload/ffmpeg files. The included Compose files configure them and set `TMPDIR` for WuzAPI.
- [ ] Keep Redis persistence disabled (`--save "" --appendonly no`). Consider disabling or encrypting host swap and core dumps.
- [ ] Encrypt and restrict access to backups of the **`wuzapi_pg`** volume and the `wuzapi_dbdata` volume: they contain WhatsApp session keys and related data. Protect `app_pg` backups and store encryption keys separately from backups.
- [ ] Set `CONTROLLER_NAME` and `PRIVACY_CONTACT_EMAIL`, and review the privacy policy and terms before offering the service to other users.
- [ ] The app trusts one reverse proxy hop (`trust proxy: 1`). Keep the app port bound to localhost so clients cannot reach it directly and forge forwarded headers; review this setting if you use additional proxies or a CDN.
- [ ] Keep the host, container images, and dependencies updated, and monitor the service without logging message content or secrets.
