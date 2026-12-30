# transcribe-tinyasr

Servidor HTTP mínimo que expõe o [TinyASR](https://github.com/dkaraush/tinyasr) com a mesma API usada pelo Zapiro para o Speaches/Whisper: `POST /v1/audio/transcriptions` (multipart com `file`, `model`, `language`, `response_format`) devolvendo `{"text": "..."}`. Também responde `GET /health` e `GET /v1/models`.

O código do TinyASR está em `vendor/tinyasr` (commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`, Apache 2.0). O servidor é escrito em Rust (axum) e usa a API Rust do TinyASR no modo de arquivo (passe completo com contexto). O beam padrão do serviço é **1 (guloso)**, explícito no código (`DEFAULT_BEAM = 1`) para preservar os resultados do benchmark; `TINYASR_BEAM` aceita 1–16. Na biblioteca vendorizada, `Transcription::new` faz `beam.max(1)`, então 0 também virava guloso.

## Contrato

- `file`: qualquer formato que o ffmpeg leia (OGG/Opus do WhatsApp, WAV, MP3, M4A, MP4...). Decodificado para PCM f32 16 kHz mono.
  - O caminho normal usa ffmpeg só por pipes, com `-protocol_whitelist pipe` antes de `-i`.
  - M4A/MP4 com `moov` no fim não pode ser demuxado de um pipe não pesquisável. Somente quando o upload é ISO-BMFF (`ftyp`) e a decodificação por pipe falha, o servidor grava o áudio em um arquivo temporário 0600 em `/tmp` (tmpfs de 64 MB, comportando dois uploads de 25 MB), decodifica com `-protocol_whitelist file,pipe` no caminho temporário controlado e depois sobrescreve o arquivo com zeros e o remove em todos os caminhos (sucesso, erro, timeout e cancelamento). Protocolos de rede nunca são permitidos.
- `model`: aceito e ignorado (o app envia `TRANSCRIBE_MODEL`).
- `language`: um idioma do pacote (`en`, `es`, `it`, `pt`); variantes como `pt-BR`/`pt_BR` viram `pt`. Ausente, vazio ou `auto` usa `TINYASR_DEFAULT_LANGUAGE`. O padrão do serviço é `pt`; se `TINYASR_DEFAULT_LANGUAGE` estiver vazio ou `auto`, o boot resolve para `pt` (ou o primeiro idioma disponível no modelo). Um idioma padrão inválido falha no boot; um idioma pedido fora do pacote retorna HTTP 400. O TinyASR não faz detecção automática de idioma.
- `response_format`: `json` (padrão), `text` ou `verbose_json`.
- Limites: upload até `TINYASR_MAX_UPLOAD_MB` (25 MB por padrão; o tamanho real de `audio` é rechecado contra o teto), áudio até `TINYASR_MAX_AUDIO_SECONDS` (610 s por padrão; o app aceita até 600 s e os 10 s extras dão folga para vídeo), `TINYASR_CONCURRENCY` (2) transcrições simultâneas e uma fila pequena (`TINYASR_QUEUE`, 2) que espera `TINYASR_QUEUE_TIMEOUT_SECONDS` (10 s). A admissão acontece antes de ler o corpo multipart; sem vaga após a espera curta, retorna HTTP 503.
- Decodificação: teto de bytes lidos do stdout do ffmpeg (`(max_audio_seconds + 1) * 16000 * 4`), timeout de `TINYASR_DECODE_TIMEOUT_SECONDS` (60 s) e processo filho encerrado e reaptado em timeout, excesso ou erro.
- Transcrição: timeout de `TINYASR_TRANSCRIBE_TIMEOUT_SECONDS` (120 s) e cancelamento cooperativo quando o cliente desconecta ou o prazo expira. O trabalho bloqueante verifica o cancelamento entre os blocos `push` e entre os pedaços consumidos do iterador; a vaga de concorrência só é liberada quando esse trabalho termina.

## Variáveis

| Variável | Padrão | Uso |
|---|---|---|
| `TINYASR_MODEL_PATH` | `/models/model.tzf` | modelo |
| `TINYASR_VAD_PATH` | `/models/silero_vad.onnx` | Silero VAD |
| `TINYASR_THREADS` | `1` (1–8) | threads internas do TinyASR |
| `TINYASR_DEFAULT_LANGUAGE` | `pt` | idioma quando ausente, vazio ou `auto`; vazio/`auto` vira `pt` ou o primeiro idioma; inválido falha no boot |
| `TINYASR_BEAM` | `1` (1–16) | largura do beam; `1` é guloso e preserva o benchmark |
| `TINYASR_MAX_UPLOAD_MB` | `25` (1–64) | teto do upload e do campo `file` |
| `TINYASR_MAX_AUDIO_SECONDS` | `610` (1–3600) | teto de duração decodificada |
| `TINYASR_CONCURRENCY` | `2` (1–4) | transcrições simultâneas |
| `TINYASR_QUEUE` | `2` (0–8) | requisições na fila curta de admissão |
| `TINYASR_QUEUE_TIMEOUT_SECONDS` | `10` (1–60) | espera máxima na fila antes do 503 |
| `TINYASR_DECODE_TIMEOUT_SECONDS` | `60` (1–300) | timeout do ffmpeg |
| `TINYASR_TRANSCRIBE_TIMEOUT_SECONDS` | `120` (1–600) | timeout da transcrição |
| `FFMPEG_PATH` | `ffmpeg` | binário ffmpeg |
| `PORT` | `8000` (1–65535) | porta HTTP |

Valores fora dos intervalos ou não numéricos falham no boot.

## Modelos: revisão e integridade

- Revisão do Hugging Face fixada no `Dockerfile`: `HF_REVISION=0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239` (`TelegramMessenger/TinyASR`, pacote `en-es-it-pt`).
- `model.tzf.gz`: SHA-256 `7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20`.
- `silero_vad.onnx.gz`: SHA-256 `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`.
- O build confere o SHA-256 dos arquivos `.gz` antes de descompactar com `gunzip`. Como o gzip verificado determina o conteúdo descompactado, a integridade de `model.tzf`/`silero_vad.onnx` já é garantida no build; não há reverificação em runtime.

## Privacidade e segurança

- No Docker Compose, o serviço roda apenas na rede interna `tinyasr-internal` (`internal: true`), compartilhada somente com o `app`; o `app` continua também na rede `default`. O serviço não tem rota externa.
- A porta não é publicada e o serviço **não tem autenticação**. Não publique a porta; é feita para ser acessada só pelo `app`. Se um dia precisar ser exposto, coloque autenticação (por exemplo, bearer) na frente.
- `curl` permanece na imagem apenas para o `HEALTHCHECK` local em `127.0.0.1:8000/health`.
- Container com `read_only`, `init: true`, `mem_limit`/`memswap_limit` iguais (sem swap), `ulimits.core` 0 (sem core dumps), `pids_limit`, `cap_drop: ALL`, `no-new-privileges` e `/tmp` em tmpfs com `noexec,nosuid,nodev`.
- Usuário sem privilégios (uid 10001).
- O caminho normal decodifica por pipes e mantém áudio/PCM só em memória; os buffers principais de áudio e PCM são zerados em todos os caminhos, inclusive erro, timeout e cancelamento. O fallback de M4A/MP4 usa `/tmp` (tmpfs) apenas enquanto decodifica e zera/remove o arquivo em todos os caminhos.
- Logs só com metadados (idioma, bytes, duração, tempo). O áudio e o texto da transcrição nunca são registrados nem persistidos.
- `SIGTERM` e `SIGINT` encerram o servidor de forma limpa.

## Testes

```bash
cargo test --release   # normalização de idioma e resolução do idioma padrão
```

## Licença e atribuição

Ver `NOTICE`. TinyASR e modelos: Apache 2.0. Treino principalmente com YODAS v3 (CC BY 3.0). Silero VAD: MIT.
