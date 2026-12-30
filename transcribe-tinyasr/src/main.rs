//! Servidor HTTP mínimo compatível com a API de transcrição da OpenAI
//! (`POST /v1/audio/transcriptions`) usando o TinyASR (Apache 2.0).
//!
//! Privacidade: o áudio e o texto nunca são gravados em log. O áudio enviado
//! fica só em memória; o ffmpeg lê e escreve por pipes. Exceção documentada:
//! M4A/MP4 com `moov` no fim, que não é decodificável por pipe, usa um arquivo
//! temporário em tmpfs apenas durante a decodificação (zerado e removido em
//! todos os caminhos).

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{DefaultBodyLimit, Multipart, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use tinyasr::{Models, Transcription, Word};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const DEFAULT_MODEL_PATH: &str = "/models/model.tzf";
const DEFAULT_VAD_PATH: &str = "/models/silero_vad.onnx";
/// Padrão explícito: 1 (guloso), preservando os resultados do benchmark.
const DEFAULT_BEAM: usize = 1;
const DEFAULT_MAX_AUDIO_SECONDS: f32 = 610.0;
const DEFAULT_TRANSCRIBE_TIMEOUT_SECONDS: u64 = 120;
const DEFAULT_QUEUE: usize = 2;
const DEFAULT_QUEUE_WAIT_SECONDS: u64 = 10;

struct Config {
    model_path: String,
    vad_path: String,
    threads: usize,
    default_language: String,
    beam: usize,
    max_upload_bytes: usize,
    max_audio_seconds: f32,
    concurrency: usize,
    queue: usize,
    queue_wait: Duration,
    decode_timeout: Duration,
    transcribe_timeout: Duration,
    ffmpeg: String,
}

fn env_string(name: &str, default: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.trim().is_empty() => v.trim().to_string(),
        _ => default.to_string(),
    }
}

fn env_bounded_usize(name: &str, default: usize, min: usize, max: usize) -> Result<usize, String> {
    match std::env::var(name) {
        Err(_) => Ok(default),
        Ok(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                return Ok(default);
            }
            let value: usize = t
                .parse()
                .map_err(|_| format!("{name} inválido: esperado inteiro entre {min} e {max}"))?;
            if !(min..=max).contains(&value) {
                return Err(format!("{name} fora do intervalo permitido ({min}..={max})"));
            }
            Ok(value)
        }
    }
}

fn env_bounded_u64(name: &str, default: u64, min: u64, max: u64) -> Result<u64, String> {
    match std::env::var(name) {
        Err(_) => Ok(default),
        Ok(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                return Ok(default);
            }
            let value: u64 = t
                .parse()
                .map_err(|_| format!("{name} inválido: esperado inteiro entre {min} e {max}"))?;
            if !(min..=max).contains(&value) {
                return Err(format!("{name} fora do intervalo permitido ({min}..={max})"));
            }
            Ok(value)
        }
    }
}

fn env_bounded_f32(name: &str, default: f32, min: f32, max: f32) -> Result<f32, String> {
    match std::env::var(name) {
        Err(_) => Ok(default),
        Ok(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                return Ok(default);
            }
            let value: f32 = t
                .parse()
                .map_err(|_| format!("{name} inválido: esperado número entre {min} e {max}"))?;
            if !value.is_finite() || value < min || value > max {
                return Err(format!("{name} fora do intervalo permitido ({min}..={max})"));
            }
            Ok(value)
        }
    }
}

impl Config {
    fn from_env() -> Result<Config, String> {
        let threads = env_bounded_usize("TINYASR_THREADS", 1, 1, 8)?;
        let beam = env_bounded_usize("TINYASR_BEAM", DEFAULT_BEAM, 1, 16)?;
        let max_upload_mb = env_bounded_usize("TINYASR_MAX_UPLOAD_MB", 25, 1, 64)?;
        let max_upload_bytes = max_upload_mb
            .checked_mul(1024 * 1024)
            .ok_or_else(|| "TINYASR_MAX_UPLOAD_MB causa overflow".to_string())?;
        let max_audio_seconds =
            env_bounded_f32("TINYASR_MAX_AUDIO_SECONDS", DEFAULT_MAX_AUDIO_SECONDS, 1.0, 3600.0)?;
        let concurrency = env_bounded_usize("TINYASR_CONCURRENCY", 2, 1, 4)?;
        let queue = env_bounded_usize("TINYASR_QUEUE", DEFAULT_QUEUE, 0, 8)?;
        let queue_wait = Duration::from_secs(env_bounded_u64(
            "TINYASR_QUEUE_TIMEOUT_SECONDS",
            DEFAULT_QUEUE_WAIT_SECONDS,
            1,
            60,
        )?);
        let decode_timeout = Duration::from_secs(env_bounded_u64(
            "TINYASR_DECODE_TIMEOUT_SECONDS",
            60,
            1,
            300,
        )?);
        let transcribe_timeout = Duration::from_secs(env_bounded_u64(
            "TINYASR_TRANSCRIBE_TIMEOUT_SECONDS",
            DEFAULT_TRANSCRIBE_TIMEOUT_SECONDS,
            1,
            600,
        )?);
        Ok(Config {
            model_path: env_string("TINYASR_MODEL_PATH", DEFAULT_MODEL_PATH),
            vad_path: env_string("TINYASR_VAD_PATH", DEFAULT_VAD_PATH),
            threads,
            default_language: std::env::var("TINYASR_DEFAULT_LANGUAGE").unwrap_or_else(|_| "pt".into()),
            beam,
            max_upload_bytes,
            max_audio_seconds,
            concurrency,
            queue,
            queue_wait,
            decode_timeout,
            transcribe_timeout,
            ffmpeg: env_string("FFMPEG_PATH", "ffmpeg"),
        })
    }

    fn max_pcm_bytes(&self) -> usize {
        let seconds = (self.max_audio_seconds + 1.0).ceil() as usize;
        seconds.saturating_mul(16_000 * 4)
    }
}

struct App {
    models: Models,
    cfg: Config,
    slots: Arc<Semaphore>,
    waiting: AtomicUsize,
    started: Instant,
}

fn log(msg: &str) {
    // Só metadados operacionais (status, duração, tempo). Nunca áudio nem transcrição.
    eprintln!("{msg}");
}

fn err(status: StatusCode, message: &str) -> Response {
    (status, Json(serde_json::json!({"error": {"message": message}}))).into_response()
}

fn wipe_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // write_volatile evita que o compilador elimine a limpeza antes do drop.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
}

fn wipe_f32(buf: &mut [f32]) {
    for v in buf.iter_mut() {
        unsafe { std::ptr::write_volatile(v, 0.0) };
    }
}

struct WipeBytes(Vec<u8>);

impl WipeBytes {
    fn new(v: Vec<u8>) -> Self {
        WipeBytes(v)
    }

    fn as_slice(&self) -> &[u8] {
        &self.0
    }

    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn len(&self) -> usize {
        self.0.len()
    }
}

impl Drop for WipeBytes {
    fn drop(&mut self) {
        wipe_bytes(&mut self.0);
    }
}

struct WipeF32(Vec<f32>);

impl Drop for WipeF32 {
    fn drop(&mut self) {
        wipe_f32(&mut self.0);
    }
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Arquivo temporário em tmpfs usado só quando M4A/MP4 com `moov` no fim
/// falha no pipe. Zerado e removido no drop (sucesso, erro, timeout, queda).
struct TempAudioFile {
    path: PathBuf,
}

impl TempAudioFile {
    fn create(data: &[u8]) -> std::io::Result<Self> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("tinyasr-{}-{n}.audio", std::process::id()));
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&path)?;
        if let Err(e) = file.write_all(data).and_then(|_| file.flush()) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
        Ok(TempAudioFile { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempAudioFile {
    fn drop(&mut self) {
        if let Ok(mut file) = std::fs::OpenOptions::new().write(true).open(&self.path) {
            let zeros = [0u8; 64 * 1024];
            let mut left = std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0);
            while left > 0 {
                let n = left.min(zeros.len() as u64) as usize;
                if file.write_all(&zeros[..n]).is_err() {
                    break;
                }
                left -= n as u64;
            }
            let _ = file.flush();
        }
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Normaliza o código de idioma recebido: "pt-BR", "pt_br", "portuguese" -> "pt".
fn normalize_lang(raw: &str) -> String {
    let l = raw.trim().to_lowercase();
    match l.as_str() {
        "portuguese" | "português" | "portugues" => return "pt".into(),
        "spanish" | "español" => return "es".into(),
        "english" => return "en".into(),
        "italian" | "italiano" => return "it".into(),
        _ => {}
    }
    l.split(['-', '_']).next().unwrap_or("").to_string()
}

/// Resolve o idioma padrão no boot. Vazio ou "auto" viram "pt" (ou o primeiro
/// idioma disponível no modelo). Qualquer outro código precisa existir no pacote.
fn resolve_default_language(raw: &str, supported: &[String]) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        if let Some(pt) = supported.iter().find(|s| s.eq_ignore_ascii_case("pt")) {
            return Ok(pt.to_lowercase());
        }
        return supported
            .first()
            .map(|s| s.to_lowercase())
            .ok_or_else(|| "modelo não informou nenhum idioma disponível".to_string());
    }
    let normalized = normalize_lang(trimmed);
    if supported.iter().any(|s| s.eq_ignore_ascii_case(&normalized)) {
        Ok(normalized)
    } else {
        Err(format!(
            "TINYASR_DEFAULT_LANGUAGE inválido ({trimmed}); disponíveis: {}",
            supported.join(", ")
        ))
    }
}

/// Admite no máximo `concurrency` requisições processando e uma fila curta.
/// Chamada antes de ler o corpo multipart; sem vaga após espera curta, HTTP 503.
async fn admit(app: &App) -> Result<OwnedSemaphorePermit, Response> {
    if let Ok(permit) = app.slots.clone().try_acquire_owned() {
        return Ok(permit);
    }
    if app.waiting.fetch_add(1, Ordering::SeqCst) >= app.cfg.queue {
        app.waiting.fetch_sub(1, Ordering::SeqCst);
        return Err(err(
            StatusCode::SERVICE_UNAVAILABLE,
            "serviço ocupado; tente novamente em instantes",
        ));
    }
    struct WaitingGuard<'a>(&'a AtomicUsize);
    impl Drop for WaitingGuard<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let _waiting = WaitingGuard(&app.waiting);
    match tokio::time::timeout(app.cfg.queue_wait, app.slots.clone().acquire_owned()).await {
        Ok(Ok(permit)) => Ok(permit),
        Ok(Err(_)) => Err(err(StatusCode::SERVICE_UNAVAILABLE, "serviço encerrando")),
        Err(_) => Err(err(
            StatusCode::SERVICE_UNAVAILABLE,
            "serviço ocupado; tente novamente em instantes",
        )),
    }
}

async fn health(State(app): State<Arc<App>>) -> Response {
    Json(serde_json::json!({
        "status": "ok",
        "engine": "tinyasr",
        "languages": app.models.langs(),
        "uptime_s": app.started.elapsed().as_secs(),
    }))
    .into_response()
}

async fn list_models(State(app): State<Arc<App>>) -> Response {
    Json(serde_json::json!({
        "object": "list",
        "data": [{"id": "tinyasr", "object": "model", "owned_by": "tinyasr", "languages": app.models.langs()}]
    }))
    .into_response()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DecodeFailure {
    Invalid,
    TooLong,
    Timeout,
}

fn is_iso_bmff(audio: &[u8]) -> bool {
    audio.len() >= 12 && &audio[4..8] == b"ftyp"
}

/// Lê o stdout do ffmpeg com teto de bytes, escreve o stdin (quando houver),
/// e encerra/reapta o processo filho em timeout, excesso ou erro.
async fn collect_decode(
    app: &App,
    mut child: Child,
    audio: Option<&[u8]>,
) -> Result<WipeF32, DecodeFailure> {
    let max_bytes = app.cfg.max_pcm_bytes();
    let stdin = child.stdin.take();
    let mut stdout = child.stdout.take().ok_or(DecodeFailure::Invalid)?;
    let outcome = tokio::time::timeout(app.cfg.decode_timeout, async {
        let writer = async move {
            if let (Some(mut stdin), Some(audio)) = (stdin, audio) {
                let res = stdin.write_all(audio).await;
                let _ = stdin.shutdown().await;
                res
            } else {
                Ok(())
            }
        };
        let reader = async move {
            let mut out = WipeBytes::new(Vec::new());
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = stdout.read(&mut buf).await.map_err(|_| DecodeFailure::Invalid)?;
                if n == 0 {
                    break;
                }
                if out.len().saturating_add(n) > max_bytes {
                    wipe_bytes(&mut buf);
                    return Err(DecodeFailure::TooLong);
                }
                out.0.extend_from_slice(&buf[..n]);
            }
            wipe_bytes(&mut buf);
            Ok(out)
        };
        tokio::pin!(writer);
        tokio::pin!(reader);
        let mut writer_done = false;
        let mut reader_done = false;
        let mut read_result: Option<Result<WipeBytes, DecodeFailure>> = None;
        while !writer_done || !reader_done {
            tokio::select! {
                res = &mut writer, if !writer_done => {
                    writer_done = true;
                    // PIPE quebrado ou erro de escrita: o status/leitura do filho decide o erro.
                    let _ = res;
                }
                res = &mut reader, if !reader_done => {
                    reader_done = true;
                    match res {
                        Ok(out) => read_result = Some(Ok(out)),
                        Err(e) => return Err(e),
                    }
                }
            }
        }
        let out = read_result.ok_or(DecodeFailure::Invalid)??;
        let status = child.wait().await.map_err(|_| DecodeFailure::Invalid)?;
        if !status.success() || out.is_empty() {
            return Err(DecodeFailure::Invalid);
        }
        let samples = out
            .0
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        Ok(WipeF32(samples))
    })
    .await;
    match outcome {
        Ok(Ok(pcm)) => Ok(pcm),
        Ok(Err(failure)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(failure)
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(DecodeFailure::Timeout)
        }
    }
}

fn spawn_pipe_ffmpeg(app: &App, limit: &str) -> std::io::Result<Child> {
    Command::new(&app.cfg.ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            "pipe",
            "-i",
            "pipe:0",
            "-t",
            limit,
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "f32le",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

fn spawn_file_ffmpeg(app: &App, limit: &str, path: &Path) -> std::io::Result<Child> {
    // Fallback restrito ao caminho temporário controlado pelo servidor, só para
    // ISO-BMFF (M4A/MP4) que exige seek. Nunca aceita protocolos de rede.
    Command::new(&app.cfg.ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            path.to_str().unwrap_or(""),
            "-t",
            limit,
            "-vn",
            "-sn",
            "-dn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "f32le",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

/// Decodifica qualquer formato aceito pelo ffmpeg para PCM f32 16 kHz mono.
/// Normalmente só por pipes (`-protocol_whitelist pipe`). Se um M4A/MP4 com
/// `moov` no fim falhar no pipe, tenta uma vez com arquivo temporário em tmpfs.
async fn decode(app: &App, audio: &[u8]) -> Result<WipeF32, Response> {
    let limit = format!("{:.3}", app.cfg.max_audio_seconds + 1.0);
    let first = match spawn_pipe_ffmpeg(app, &limit) {
        Ok(child) => child,
        Err(_) => return Err(err(StatusCode::INTERNAL_SERVER_ERROR, "ffmpeg indisponível")),
    };
    match collect_decode(app, first, Some(audio)).await {
        Ok(pcm) => Ok(pcm),
        Err(DecodeFailure::Timeout) => {
            Err(err(StatusCode::GATEWAY_TIMEOUT, "tempo esgotado ao decodificar o áudio"))
        }
        Err(DecodeFailure::TooLong) => Err(err(StatusCode::PAYLOAD_TOO_LARGE, "áudio longo demais")),
        Err(DecodeFailure::Invalid) => {
            if !is_iso_bmff(audio) {
                return Err(err(
                    StatusCode::BAD_REQUEST,
                    "áudio inválido ou formato não suportado",
                ));
            }
            let temp = match TempAudioFile::create(audio) {
                Ok(t) => t,
                Err(_) => {
                    return Err(err(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "falha ao preparar o áudio",
                    ))
                }
            };
            let child = match spawn_file_ffmpeg(app, &limit, temp.path()) {
                Ok(c) => c,
                Err(_) => {
                    return Err(err(StatusCode::INTERNAL_SERVER_ERROR, "ffmpeg indisponível"))
                }
            };
            let fallback = collect_decode(app, child, None).await;
            drop(temp);
            match fallback {
                Ok(pcm) => Ok(pcm),
                Err(DecodeFailure::Timeout) => Err(err(
                    StatusCode::GATEWAY_TIMEOUT,
                    "tempo esgotado ao decodificar o áudio",
                )),
                Err(DecodeFailure::TooLong) => {
                    Err(err(StatusCode::PAYLOAD_TOO_LARGE, "áudio longo demais"))
                }
                Err(DecodeFailure::Invalid) => Err(err(
                    StatusCode::BAD_REQUEST,
                    "áudio inválido ou formato não suportado",
                )),
            }
        }
    }
}

enum TranscribeError {
    Cancelled,
    Failed,
}

fn append_piece(out: &mut String, piece: Vec<Word>) {
    for w in piece {
        if !out.is_empty() && !w.join {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
}

fn transcribe(
    models: &Models,
    lang: &str,
    beam: usize,
    pcm: &[f32],
    cancelled: &AtomicBool,
) -> Result<String, TranscribeError> {
    let mut tr = Transcription::new(models, lang, beam).map_err(|_| TranscribeError::Failed)?;
    let mut out = String::new();
    let is_cancelled = || cancelled.load(Ordering::SeqCst);
    for chunk in pcm.chunks(16_000 * 10) {
        if is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        tr.push(chunk);
        // Consome os pedaços já prontos antes do próximo push, sem mudar o texto
        // final (o iterador do TinyASR entrega o mesmo resultado incrementalmente).
        while let Some(piece) = tr.next() {
            if is_cancelled() {
                return Err(TranscribeError::Cancelled);
            }
            append_piece(&mut out, piece);
        }
        if is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
    }
    tr.finish();
    while let Some(piece) = tr.next() {
        if is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        append_piece(&mut out, piece);
    }
    if is_cancelled() {
        return Err(TranscribeError::Cancelled);
    }
    Ok(out.trim().to_string())
}

async fn transcriptions(State(app): State<Arc<App>>, mut mp: Multipart) -> Response {
    let t0 = Instant::now();
    // Admissão antes de ler qualquer byte do corpo multipart.
    let permit = match admit(&app).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut file: Option<WipeBytes> = None;
    let mut fields: HashMap<String, String> = HashMap::new();
    loop {
        let field = match mp.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                let status = if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    StatusCode::PAYLOAD_TOO_LARGE
                } else {
                    StatusCode::BAD_REQUEST
                };
                return err(status, "multipart inválido ou arquivo grande demais");
            }
        };
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            match field.bytes().await {
                Ok(b) => {
                    if b.len() > app.cfg.max_upload_bytes {
                        return err(StatusCode::PAYLOAD_TOO_LARGE, "arquivo grande demais");
                    }
                    file = Some(WipeBytes::new(b.to_vec()));
                }
                Err(_) => return err(StatusCode::PAYLOAD_TOO_LARGE, "arquivo grande demais"),
            }
        } else if let Ok(v) = field.text().await {
            fields.insert(name, v);
        }
    }
    let Some(audio) = file.filter(|f| !f.is_empty()) else {
        return err(StatusCode::BAD_REQUEST, "campo 'file' obrigatório");
    };
    if audio.len() > app.cfg.max_upload_bytes {
        return err(StatusCode::PAYLOAD_TOO_LARGE, "arquivo grande demais");
    }

    // Idioma: um só por reconhecimento (o TinyASR não adivinha). "auto" ou ausente usa o padrão.
    let requested = fields.get("language").map(|s| s.trim().to_string()).unwrap_or_default();
    let lang = if requested.is_empty() || requested.eq_ignore_ascii_case("auto") {
        normalize_lang(&app.cfg.default_language)
    } else {
        normalize_lang(&requested)
    };
    let supported: Vec<String> = app
        .models
        .langs()
        .iter()
        .map(|s| s.to_lowercase())
        .collect();
    if !supported.contains(&lang) {
        return err(
            StatusCode::BAD_REQUEST,
            &format!(
                "idioma não suportado por este modelo: {lang} (disponíveis: {})",
                supported.join(", ")
            ),
        );
    }
    let format = fields
        .get("response_format")
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_else(|| "json".into());

    let upload_bytes = audio.len();
    let pcm = match decode(&app, audio.as_slice()).await {
        Ok(p) => {
            drop(audio);
            p
        }
        Err(r) => return r,
    };
    let seconds = pcm.0.len() as f32 / 16_000.0;
    if seconds > app.cfg.max_audio_seconds {
        return err(StatusCode::PAYLOAD_TOO_LARGE, "áudio longo demais");
    }

    let cancelled = Arc::new(AtomicBool::new(false));
    let _disconnect_guard = CancelOnDrop(Arc::clone(&cancelled));
    let app2 = app.clone();
    let lang2 = lang.clone();
    let cancel2 = Arc::clone(&cancelled);
    let t1 = Instant::now();
    let job = tokio::task::spawn_blocking(move || {
        // A vaga só sai quando o trabalho bloqueante realmente termina.
        let _permit = permit;
        transcribe(&app2.models, &lang2, app2.cfg.beam, &pcm.0, &cancel2)
    });
    let result = tokio::time::timeout(app.cfg.transcribe_timeout, job).await;
    let text = match result {
        Ok(Ok(Ok(t))) => t,
        Ok(Ok(Err(TranscribeError::Cancelled))) => {
            return err(StatusCode::SERVICE_UNAVAILABLE, "transcrição cancelada")
        }
        Ok(Ok(Err(TranscribeError::Failed))) => {
            return err(StatusCode::BAD_REQUEST, "não foi possível transcrever")
        }
        Ok(Err(_)) => {
            return err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "falha interna na transcrição",
            )
        }
        Err(_) => {
            cancelled.store(true, Ordering::SeqCst);
            return err(
                StatusCode::GATEWAY_TIMEOUT,
                "tempo esgotado ao transcrever o áudio",
            );
        }
    };
    log(&format!(
        "transcription ok lang={lang} bytes={upload_bytes} audio_s={seconds:.1} decode_ms={} total_ms={}",
        t1.duration_since(t0).as_millis(),
        t0.elapsed().as_millis()
    ));
    match format.as_str() {
        "text" => ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response(),
        "verbose_json" => Json(serde_json::json!({
            "task": "transcribe",
            "language": lang,
            "duration": seconds,
            "text": text
        }))
        .into_response(),
        _ => Json(serde_json::json!({"text": text})).into_response(),
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = term.recv() => {},
            _ = tokio::signal::ctrl_c() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
    log("serviço encerrando");
}

#[tokio::main]
async fn main() {
    let mut cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            log(&format!("configuração inválida: {e}"));
            std::process::exit(1);
        }
    };
    let t0 = Instant::now();
    let mut models = match Models::load_file(&cfg.model_path, &cfg.vad_path) {
        Ok(m) => m,
        Err(e) => {
            log(&format!("falha ao carregar o modelo: {e}"));
            std::process::exit(1);
        }
    };
    let supported: Vec<String> = models.langs().iter().map(|s| s.to_lowercase()).collect();
    cfg.default_language = match resolve_default_language(&cfg.default_language, &supported) {
        Ok(lang) => lang,
        Err(e) => {
            log(&format!("falha na configuração de idioma: {e}"));
            std::process::exit(1);
        }
    };
    models.set_threads(cfg.threads);
    log(&format!(
        "tinyasr carregado em {} ms; idiomas: {}; padrão: {}; threads: {}; beam: {}",
        t0.elapsed().as_millis(),
        models.langs().join(","),
        cfg.default_language,
        cfg.threads,
        cfg.beam
    ));
    let port = match env_bounded_usize("PORT", 8000, 1, 65535) {
        Ok(p) => p as u16,
        Err(e) => {
            log(&format!("configuração inválida: {e}"));
            std::process::exit(1);
        }
    };
    let body_limit = cfg
        .max_upload_bytes
        .checked_add(64 * 1024)
        .unwrap_or(cfg.max_upload_bytes);
    let app = Arc::new(App {
        slots: Arc::new(Semaphore::new(cfg.concurrency)),
        waiting: AtomicUsize::new(0),
        models,
        cfg,
        started: Instant::now(),
    });
    let router = Router::new()
        .route("/health", get(health))
        .route("/v1/models", get(list_models))
        .route("/v1/audio/transcriptions", post(transcriptions))
        .layer(DefaultBodyLimit::max(body_limit))
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .expect("bind");
    log(&format!("ouvindo na porta {port}"));
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("server");
}

#[cfg(test)]
mod tests {
    use super::{normalize_lang, resolve_default_language};

    #[test]
    fn normalizes_language_codes() {
        assert_eq!(normalize_lang("pt"), "pt");
        assert_eq!(normalize_lang("pt-BR"), "pt");
        assert_eq!(normalize_lang(" PT_br "), "pt");
        assert_eq!(normalize_lang("portuguese"), "pt");
        assert_eq!(normalize_lang("es-419"), "es");
        assert_eq!(normalize_lang("de"), "de");
    }

    #[test]
    fn resolves_default_language_empty_auto_and_invalid() {
        let langs = vec![
            "en".to_string(),
            "es".to_string(),
            "it".to_string(),
            "pt".to_string(),
        ];
        assert_eq!(resolve_default_language("", &langs), Ok("pt".into()));
        assert_eq!(resolve_default_language("auto", &langs), Ok("pt".into()));
        assert_eq!(resolve_default_language(" AUTO ", &langs), Ok("pt".into()));
        assert_eq!(resolve_default_language("pt-BR", &langs), Ok("pt".into()));
        assert_eq!(resolve_default_language("es", &langs), Ok("es".into()));
        assert!(resolve_default_language("de", &langs).is_err());
        assert!(resolve_default_language("auto", &[]).is_err());
        assert_eq!(
            resolve_default_language("auto", &["en".to_string(), "es".to_string()]),
            Ok("en".into())
        );
    }
}
