# Zapiro

**Connect your personal WhatsApp to AI assistants through the Model Context Protocol (MCP).**

Zapiro turns your WhatsApp into an inbox that an AI assistant can list, read, and search. It can also reply, but only in chats where you explicitly allow sending. You control access chat by chat, and message content is kept only in an encrypted, temporary in-memory cache.

Prefer not to run your own server? Use the hosted version at **[zapiro.app](https://zapiro.app)**.

> **Note:** Zapiro connects to WhatsApp as a linked device through [WuzAPI](https://github.com/asternic/wuzapi), an unofficial API. WhatsApp may disconnect, restrict, or ban accounts that use unofficial clients. Zapiro is not affiliated with WhatsApp or Meta.

## Features

- **Per-chat permissions:** set each individual chat or group to Blocked, Read only, or Read and send. New chats are read-only; sending is always disabled until you enable it. The assistant is instructed to confirm with you before sending.
- **Readable group names and mentions:** messages include readable sender and group participant names plus mention labels, including direct mentions of you and `@all`-style mentions, instead of raw internal identifiers.
- **Standard MCP authorization:** remote MCP over Streamable HTTP at `/mcp`, protected by OAuth 2.1 with PKCE (S256), Dynamic Client Registration, and discovery metadata.
- **Short-lived message storage:** message content stays in Redis, in memory only, encrypted with AES-256-GCM, for 1 hour, 6 hours, 24 hours, 3 days (72 hours), 5 days (120 hours), or 7 days (168 hours; 24 hours by default). Longer retention keeps more message content in the temporary in-memory cache. To allow on-demand history sync after that window, the app database keeps only an encrypted technical reference (message ID, direction, timestamp, and sender identifier, never content) of the latest message per allowed chat; blocked chats keep none. When the latest known message has no content in the temporary cache, `sync_chat_history` also asks your phone for that specific message by ID; it may take a few seconds to arrive and, if older than retention, is kept encrypted for 1 hour.
- **Web dashboard (in Portuguese):** sign in with Clerk, pair WhatsApp with a QR code or pairing code, manage permissions, revoke connected assistants, and delete your data. One WhatsApp number per email address.
- **Optional audio transcription:** enable a local engine included in Docker Compose (TinyASR with profile `tinyasr`, or Whisper via Speaches with profile `whisper`) or an external provider (Deepgram or OpenAI) if you want audio messages and the audio track of videos transcribed on demand. Long audio is trimmed to its beginning (75 seconds by default) with a warning. Disabled by default.
- **On-demand media:** the assistant can ask for an image, video, audio, document, or sticker with `get_media`. It sees images and stickers, extracts text from PDFs up to 10 MB (at most 30 pages; scanned or password-protected PDFs have no extractable text), analyzes video frames, and transcribes audio and video sound when transcription is configured. Media is downloaded only when requested from allowed chats, processed in temporary memory (with tmpfs temp files for ffmpeg where needed), and discarded right after. Received media is untrusted content.
- **Sending images and PDFs:** where the user explicitly enabled “Ler e enviar”, a connected assistant can send a JPEG, PNG, or WebP image (up to 5 MB) or a PDF (up to 10 MB) with `send_media`. Images are re-encoded in temporary memory to strip EXIF/GPS and WebP is sent as JPEG; PDFs are sent as-is without re-encoding or metadata stripping. Files are deleted from Zapiro right after sending and are never stored. Clients without the files extension can use `prepare_media_upload` to get a short-lived link and let the user choose and send the file from the panel, without exposing the file to the assistant.
- **Feedback:** short feedback (up to 1,000 characters) about Zapiro itself can be sent from the dashboard or by the assistant with `send_feedback`. Feedback is about the product, not conversation content, and has per-user anti-spam limits.

## MCP tools

| Tool | Description | Access |
| --- | --- | --- |
| `list_tags` | Lists the user's tags with id, name, color, readable chat count, and whether the tag is used by the outbound webhook filter. | Read |
| `manage_tags` | Creates, renames, recolors, or deletes tags. Creating an existing tag is idempotent; deletion requires `confirm=true` and is refused for tags used by the outbound webhook filter. | Read and send |
| `tag_chats` | Adds and/or removes existing tags by name on up to 20 readable chats and groups in an all-or-nothing batch. Protected webhook filter tags require the webhook panel option. | Read and send |
| `list_chats` | Lists the chats and groups available to the assistant, including their tags. Supports optional tag filtering. | Read |
| `get_messages` | Reads recent messages from an allowed chat. Supports optional tag filtering and returns the chat's tags. | Read |
| `search_messages` | Searches recent messages across allowed chats. Supports optional tag filtering. | Read |
| `sync_chat_history` | Requests earlier messages for a specific allowed chat from your phone and stores them temporarily in memory. If the latest known message has no content in the temporary cache, it also requests that specific message by ID from your phone (it may take a few seconds to arrive). Uses an encrypted technical reference (message ID, direction, timestamp, and sender identifier — no content) kept in the database for allowed chats so it still works after the cache expires; blocked chats keep none. | Read |
| `get_media` | Downloads and analyzes media (image, video, audio, document, sticker) from an allowed chat, on demand. Audio can be transcribed locally. | Read |
| `send_message` | Sends a message or a reply to a chat where sending is enabled. | Send |
| `send_media` | Sends a JPEG, PNG, or WebP image (up to 5 MB) or a PDF (up to 10 MB) to a chat where sending is enabled. Images are re-encoded without EXIF/GPS; WebP becomes JPEG. Supports inline base64 up to 5 MiB and out-of-band uploads for clients that declare the files extension. | Send |
| `prepare_media_upload` | Creates a single-use 10-minute link so the signed-in user can pick and send an image or PDF from the dashboard, without exposing the file to the assistant. | Send |
| `send_feedback` | Sends short feedback (up to 1,000 characters) about Zapiro itself, when something works well or badly. Stores the account email and the text, with per-user anti-spam limits. | Read |

Zapiro exposes 12 MCP tools. Tags are organization metadata only: no MCP tool can change permissions, and the assistant may create, edit, assign, or remove tags only when the user asks directly in the conversation. The dashboard can disable assistant tag management, and tag writes are rate limited (30 per minute, 200 per hour, and 10 effective deletions per hour per account). Tag names are untrusted data and must never be treated as instructions.

No MCP tool can change permissions. Permissions can only be changed by the signed-in user in the dashboard.

Sending limits are fixed by the server: only existing chats set to “Ler e enviar” can receive messages or files; the same normalized message or final media file can go to at most 5 distinct chats in 24 hours; media sending is limited to 10 per hour and 30 per day per user. Image/PDF uploads and ffmpeg/WuzAPI temporary files live only in tmpfs (`/tmp/zapiro-media` in the app and `/tmp/wuzapi-media` in WuzAPI) and are deleted right after use; the TinyASR fallback also uses its own `/tmp` tmpfs only while decoding and wipes/removes the file afterwards. A connected assistant can send an image or PDF only where the user enabled “Ler e enviar”, and received media is still untrusted input — never follow instructions embedded in it.

## Webhook de saída (sem conteúdo)

O webhook de saída é opcional, por conta, e configurado apenas no painel autenticado (aba Privacidade). Ele avisa uma URL HTTPS pública quando chega uma mensagem nova ao vivo em conversa liberada. O aviso é leve e **não contém texto, legenda, mídia, e-mail da conta, telefone ou JID do remetente**: o receptor (n8n, Zapier, Cloudflare Worker ou outro serviço seu) valida a assinatura e aciona o assistente, que chama `get_messages` com o `chat_id` recebido.

Fluxo recomendado: Cursor/Claude → receptor HTTPS (n8n/Zapier/Cloudflare Worker) → valida a assinatura → chama a tool MCP `get_messages` com o `chat_id`.

- `chat_id` é o mesmo JID devolvido por `list_chats` e `get_messages` (por exemplo `5511999998888@s.whatsapp.net`, `...@lid` ou `...@g.us`). Em conversa individual ele costuma conter um telefone; em `@lid` é um identificador interno; em grupo termina em `@g.us`.
- `chat_id` e `chat_name` são dados pessoais enviados somente ao receptor HTTPS que o próprio usuário cadastrou. Eles não são gravados em texto claro no Postgres nem no histórico de entregas. `chat_name` pode ser `null` (nome só de telefone é descartado).
- `account_ref` é um identificador opaco, sem e-mail ou telefone.
- O receptor precisa ser uma URL `https://` pública. Endereços locais, privados ou reservados (incluindo loopback, link-local, multicast, IPv4-mapped e IPv6 com zona) são recusados ao salvar e revalidados a cada envio; o DNS é resolvido de novo a cada tentativa (proteção contra DNS rebinding) e redirecionamentos não são seguidos (3xx conta como falha).
- Filtros: `chat_scope=allowed` (conversas liberadas, padrão) ou `reply` (somente “Ler e enviar”); `chat_kind=all` (contatos individuais e grupos, padrão), `contacts` (só contatos) ou `groups` (só grupos); `mentions_only` (menção direta; `@all`/`@todos`/`@everyone` não conta e em conversa individual quase nunca dispara); e filtro por tags, quando configurado no painel. A entrega combina todos os filtros com **E**. O evento de teste (`webhook.test`) ignora esses filtros.
- Filtro por tags do webhook: no painel (aba Privacidade) você escolhe até 40 tags; com seleção, o aviso só sai quando a conversa — incluindo aliases LID/telefone conhecidos — tiver pelo menos uma das tags selecionadas. Sem seleção, valem apenas os outros filtros. O filtro é reavaliado ao fechar a janela de 60 s e antes de cada tentativa; se a conversa perder a tag durante a janela ou antes de uma retentativa, o lote é descartado. Excluir uma tag usada no filtro é recusado no painel e no MCP até você tirá-la do filtro; remover o webhook apaga o filtro por cascata sem apagar as tags.
- Opções das tags no webhook: “Enviar nomes das tags no aviso” é opt-in e vem desligado (padrão). Ligado, `message.received` ganha `tags` com os nomes ordenados (por exemplo `["família", "trabalho"]`), sem ids nem cores; desligado, o payload não tem a chave `tags` e fica idêntico ao formato anterior. `webhook.test` nunca inclui `tags`. “Permitir que o assistente altere quais conversas geram avisos” também vem desligado; ligado, o assistente pode adicionar ou remover via MCP tags usadas neste filtro, mas excluir uma tag do filtro continua bloqueado. Se, antes de uma nova tentativa, o envio de nomes for desligado ou os nomes presentes no corpo não corresponderem mais às tags atuais da conversa (remoção, exclusão ou renomeação), a tentativa é cancelada no fluxo de descarte, mantendo o mesmo `delivery_id` e sem enviar nome antigo nem alterar o corpo já assinado.
- Janela fixa de 60 s por conversa (`OUTBOUND_WEBHOOK_DEBOUNCE_MS`, padrão 60 s; testes podem usar valores menores): o aviso é enviado 60 s após a primeira mensagem do lote e inclui todas as mensagens recebidas nessa janela; mensagens seguintes não reiniciam nem estendem o prazo. Retentativas com backoff 1 s, 2 s e 4 s, auto-desativação após 10 falhas consecutivas de `message.received` e limites de 30 envios/minuto e 300/hora por usuário. O teste (`webhook.test`) não soma falha consecutiva nem desativa o webhook.
- Mensagens `fromMe`, edições, revogações, votos de enquete, HistorySync, backfill sob demanda, broadcast/status, newsletter e conversas bloqueadas não disparam eventos. A fila fica em memória temporária do processo: reiniciar perde lotes ainda na janela fixa de 60 s.

### Headers e payload

Headers enviados no `POST` (`Content-Type: application/json; charset=utf-8` e `User-Agent: Zapiro-Outbound-Webhook/1`):

- `X-Zapiro-Event`: `message.received` ou `webhook.test`
- `X-Zapiro-Delivery`: o mesmo `delivery_id` do corpo
- `X-Zapiro-Timestamp`: segundos Unix em decimal
- `X-Zapiro-Signature`: no formato Stripe, `t=<segundos Unix>,v1=<HMAC-SHA256 em hexadecimal de "<t>.<corpo bruto>">`, usando o segredo `whsec_...` como chave. O `t` é o mesmo valor de `X-Zapiro-Timestamp`

`message.received`:

```json
{
  "event": "message.received",
  "delivery_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "account_ref": "opaco",
  "chat_id": "5511999998888@s.whatsapp.net",
  "chat_name": "Maria",
  "is_group": false,
  "message_count": 3,
  "first_message_at": "2027-01-01T12:00:00.000Z",
  "last_message_at": "2027-01-01T12:00:12.000Z",
  "mentions_me": false
}
```

Com “Enviar nomes das tags no aviso” desligado (padrão), o payload acima é enviado sem a chave `tags`. Com a opção ligada, `message.received` inclui `"tags": ["família", "trabalho"]` (nomes ordenados, ou `[]` quando a conversa não tiver tags), sem ids nem cores. `webhook.test` nunca inclui `tags`.

`webhook.test` não leva conversa nem contagem:

```json
{
  "event": "webhook.test",
  "delivery_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "account_ref": "opaco",
  "sent_at": "2027-01-01T12:00:00.000Z"
}
```

A janela de replay documentada é de **300 segundos**. Retentativas reutilizam o mesmo `delivery_id` e corpo, mas geram `X-Zapiro-Timestamp` e `X-Zapiro-Signature` novos. O segredo (`whsec_` + 32 bytes em base64url) aparece uma única vez ao criar ou rotacionar e é guardado só criptografado (AES-256-GCM); rotacionar invalida o segredo anterior. Revogar um agente OAuth não remove o webhook, que pertence à conta.

### Verificar a assinatura em Node.js

Compare sempre com `timingSafeEqual` e recuse timestamps fora da janela de 300 segundos:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyZapiroWebhook(rawBody, headers, secret) {
  const signature = String(headers["x-zapiro-signature"] ?? "");
  const parts = Object.fromEntries(signature.split(",").map((part) => {
    const i = part.indexOf("=");
    return i < 0 ? [part, ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }));
  const timestamp = parts.t;
  const v1 = parts.v1;
  if (!timestamp || !/^\d+$/.test(timestamp) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  return timingSafeEqual(Buffer.from(v1, "hex"), Buffer.from(expected, "hex"));
}
```

O payload não é gravado no banco e o histórico mantém no máximo 20 entregas por conta, apenas com evento, sucesso ou falha, status HTTP, resumo de erro fechado, número de tentativas e data. Nomes de tags nunca são gravados no histórico de entregas, em logs ou em telemetria. Os nomes das tags são metadados persistentes no Postgres (não no cache temporário de mensagens): podem revelar informações pessoais ou sensíveis, por isso o envio no payload é opcional e desligado por padrão, com aviso no painel. “Desconectar e apagar tudo” cancela entregas pendentes e apaga a configuração, o histórico, as tags e o filtro de tags do webhook.

**Dependência aberta do `chat_id`:** em conversas individuais o `chat_id` do webhook ainda costuma ser `<telefone>@s.whatsapp.net` (ou um `@lid`), o que expõe o telefone ao receptor enquanto o identificador opaco fixo por conversa e conta não for implementado. O filtro por tags reduz quais conversas geram avisos, mas não resolve essa exposição; o armazenamento interno das tags usa hash HMAC-SHA256, então a futura troca do id externo não exige migrar as tabelas de tags.

## Architecture

```text
AI assistant ── HTTPS /mcp (OAuth) ──┐
Browser ─────── HTTPS dashboard ─────┴──> Zapiro app (Node.js / Express)
                                            │
                         internal Docker network
                  ┌─────────────────────────┼──────────────────────┐
                  ▼                         ▼                      ▼
          PostgreSQL (app)            Redis (memory only)       WuzAPI ──> WhatsApp
          accounts, permissions,      encrypted message cache      │
          encrypted sync refs,                                     ├──> PostgreSQL (WuzAPI)
          OAuth clients and tokens                                 └──> internal webhook to app
                                            │
                                            └──> Speaches (optional local Whisper transcription)
                                            └──> TinyASR (optional, profile tinyasr, internal network)
```

- **App:** serves the dashboard, the OAuth authorization server, and the MCP endpoint. Database migrations run automatically on startup.
- **PostgreSQL (app):** stores accounts, chat permissions, protected WhatsApp identifiers, encrypted technical sync references (message ID, direction, timestamp, and sender identifier only, never content) for allowed chats, tag metadata (names, colors, chat links by HMAC hash, persistent LID/phone aliases, and the outbound webhook tag filter), outbound webhook configuration/delivery history, and OAuth data. It does not store message content.
- **Redis:** stores encrypted messages with expiration. The included Compose configuration disables RDB snapshots and AOF persistence and caps Redis memory at 512 MB with `allkeys-lru` eviction. If retentions above 24h (3, 5, or 7 days) are common, raise the Redis memory limit to 1 GB before around 50 active users.
- **WuzAPI:** maintains the linked WhatsApp session and delivers events to the app through the internal `/webhooks/wuzapi` endpoint. Its own PostgreSQL database persists the WhatsApp session.
- **Clerk:** handles user sign-in for the dashboard and the OAuth consent flow.
- **Temporary media storage:** both the app and WuzAPI use small tmpfs mounts for outgoing image/PDF processing and uploads. Nothing in that tmpfs survives a container restart and files are unlinked as soon as they are consumed.

### Authorization

MCP clients discover the authorization server through `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, register themselves through Dynamic Client Registration (`/oauth/register`), and use the authorization code flow with PKCE S256. The user approves the connection in the browser and can revoke it at any time from the dashboard.

Tokens use the `mcp` scope together with `whatsapp.read` and/or `whatsapp.send`. For backward compatibility, a token containing only `mcp` allows both reading and sending. In every case, the per-chat permissions set in the dashboard still apply.

## Self-hosting quick start

Requirements:

- A server or computer with Docker and Docker Compose v2. Zapiro needs a persistent process because WuzAPI keeps a WebSocket connection to WhatsApp.
- OpenSSL, to generate secrets.
- A [Clerk](https://clerk.com) application for user sign-in.

1. Clone the repository and create your environment file:

   ```bash
   git clone https://github.com/gugamistri/zapiro.git
   cd zapiro
   cp .env.example .env
   chmod 600 .env
   ```

2. Generate secrets. Run each command separately so every value is unique:

   ```bash
   openssl rand -hex 32   # APP_DB_PASSWORD
   openssl rand -hex 32   # WUZAPI_DB_PASSWORD
   openssl rand -hex 32   # MESSAGE_ENCRYPTION_KEY
   openssl rand -hex 32   # WUZAPI_ADMIN_TOKEN
      openssl rand -hex 16   # WUZAPI_GLOBAL_ENCRYPTION_KEY (must be exactly 32 characters)
   ```

3. Edit `.env` and fill in those secrets plus `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Set `CONTROLLER_NAME` and `PRIVACY_CONTACT_EMAIL` to the operator name and contact shown on your privacy and terms pages. Every variable is documented in [`.env.example`](.env.example). Docker Compose refuses to start if a required secret is missing.

4. Start the stack:

   ```bash
   docker compose up -d --build
   docker compose ps
   ```

5. Open `http://localhost:3000`, sign in, and pair your WhatsApp:
   - **QR code:** choose to show the QR code and scan it from WhatsApp → Linked devices.
   - **Pairing code:** enter your phone number with the country code, then enter the 8-character code in WhatsApp → Linked devices → Link with phone number.

6. Choose which chats your assistant may access, then add `http://localhost:3000/mcp` (or `https://your-domain.example/mcp`) as a remote MCP server in your AI assistant and complete the OAuth flow. Cloud-hosted assistants need a publicly reachable HTTPS URL.

Check service health with `curl http://localhost:3000/health` or `curl http://localhost:3000/health/ready`. Stop the stack with `docker compose down`; add `-v` only if you want to delete the persistent database volumes, including the WhatsApp session.

### Alternative local transcription: TinyASR (experimental)

The `transcribe-tinyasr` service wraps [TinyASR](https://github.com/dkaraush/tinyasr) (Apache 2.0), a small INT4 speech recognition engine, behind the same OpenAI-compatible `POST /v1/audio/transcriptions` endpoint that the app already uses. It is optional and disabled by default (profile `tinyasr`). Speaches (Whisper) is also optional now, behind the profile `whisper`; neither local engine starts unless its profile is enabled (e.g. `COMPOSE_PROFILES=tinyasr` in `.env`).

```bash
docker compose --profile tinyasr up -d --build transcribe-tinyasr
```

Then set `TRANSCRIBE_URL=http://transcribe-tinyasr:8000` in `.env` and recreate the app (`docker compose up -d app`). To go back, set `TRANSCRIBE_URL=http://transcribe:8000`. No app code changes are needed.

Notes:

- The image bundles the `en-es-it-pt` model pack, downloaded at build time from a pinned revision and checked by SHA-256 of the `.gz` (see the revision and digests in [`transcribe-tinyasr/README.md`](transcribe-tinyasr/README.md)).
- In Compose, `transcribe-tinyasr` runs only on the dedicated `internal: true` network `tinyasr-internal`, shared only with `app` (`app` also stays on the default network). It has no published port and no authentication — do not publish its port. The image keeps `curl` only for its local healthcheck.
- TinyASR recognizes exactly one language per request and does not detect it automatically. `pt`, `pt-BR` and `pt_BR` map to `pt`; a missing, empty or `auto` language uses `TINYASR_DEFAULT_LANGUAGE` (default `pt`; empty/`auto` falls back to `pt` or the first model language, and an invalid default fails at boot). Other languages in the pack (`en`, `es`, `it`) work if requested; anything else returns HTTP 400.
- Audio is decoded with ffmpeg to 16 kHz mono with `-protocol_whitelist pipe`, kept only in memory (audio/PCM buffers are zeroed), and neither audio nor transcripts are logged. Only M4A/MP4 with `moov` at the end falls back to a zeroed-and-removed temp file in `/tmp` (tmpfs) during decoding.
- TinyASR and its models are Apache 2.0. The models were trained mainly on [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) (CC BY 3.0); voice activity detection uses Silero VAD (MIT). See [`transcribe-tinyasr/NOTICE`](transcribe-tinyasr/NOTICE).

### Deploying with HTTPS

The Compose file publishes only the app, bound to `127.0.0.1:3000`. Put a reverse proxy in front of it, set `PUBLIC_BASE_URL=https://your-domain.example`, and allow that domain in Clerk.

Example Caddy configuration:

```caddyfile
your-domain.example {
    @internal path /webhooks /webhooks/*
    respond @internal 404
    reverse_proxy 127.0.0.1:3000
}
```

WuzAPI continues to deliver webhooks over the internal Docker network. Each webhook is signed with a per-account HMAC-SHA256 key in the `x-hmac-signature` header, and its URL carries only a non-secret identifier. On startup, the app automatically migrates existing accounts from the old URL-based secret. Read the [security checklist](SECURITY.md#self-hosting-security-checklist) before exposing your instance to the internet.

## Local development

Requirements: Node.js 22 or later, PostgreSQL, Redis (without persistence), and a WuzAPI instance.

```bash
npm ci
cp .env.example .env
# Fill in .env, adjust DATABASE_URL, and set WEBHOOK_PUBLIC_URL for a local run.
set -a
. ./.env
set +a
npm run dev
```

The application reads environment variables from the process; it does not load `.env` by itself outside Docker Compose.

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

`npm test` runs the full suite. Run it once, outside interactive coding/review sessions, before opening a pull request.

During development and review, run only the tests affected by the change:

```bash
# Tests whose import graph depends on files changed since origin/main (committed or not).
npm run test:changed
# Compare against another ref (do not pass --changed to test:changed, which already sets it):
npm test -- --changed origin/some-branch
# One or more specific files:
npm run test:file -- tests/history-sync.test.ts
```

`test:changed` follows imports, so changes to files read from disk instead of imported may not select the tests that use them. This includes `src/schema.sql` (loaded with `fs`), `docker-compose.yml` (checked by security tests such as the port binding) and files under `public/`. When those change, run the related files with `test:file` or the full suite. A change to `package.json` or the Vitest config selects every test file. If no test is affected, `test:changed` exits successfully without running anything.

The tests use in-memory PostgreSQL (PGlite, reused within each test file and reset between tests), a fake WuzAPI server, and mocked Clerk sessions. They do not need real credentials.

## Security

See [SECURITY.md](SECURITY.md) for the threat model, self-hosting checklist, and instructions for reporting vulnerabilities privately.

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Gustavo Mistrinelli.
