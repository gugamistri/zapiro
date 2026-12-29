import type { AppConfig } from "./config.js";

export interface TranscribeOptions {
  /** Sobrescreve config.transcribeLanguage nesta chamada. "auto" omite o campo. */
  language?: string;
  /** Timeout da requisição. Padrão 120 s. */
  timeoutMs?: number;
}

export type Transcriber = (
  audio: Buffer,
  mimeType: string,
  options?: TranscribeOptions,
) => Promise<string>;

export function transcriptionConfigured(config: AppConfig): boolean {
  return Boolean(config.transcribeUrl)
    || config.transcribeProvider === "deepgram"
    || config.transcribeProvider === "openai";
}

function filenameForMime(mime: string): string {
  if (mime.includes("wav")) return "audio.wav";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "audio.mp3";
  if (mime.includes("mp4") || mime.includes("m4a")) return "audio.m4a";
  if (mime.includes("webm")) return "audio.webm";
  return "audio.ogg";
}

export async function transcribeLocal(
  config: AppConfig,
  audio: Buffer,
  mimeType: string,
  options: TranscribeOptions = {},
): Promise<string> {
  if (!config.transcribeUrl) throw new Error("TRANSCRIBE_URL ausente");
  const form = new FormData();
  const type = mimeType || "audio/ogg";
  form.set("file", new Blob([new Uint8Array(audio)], { type }), filenameForMime(type));
  form.set("model", config.transcribeModel);
  form.set("response_format", "json");
  const language = (options.language ?? config.transcribeLanguage).trim();
  if (language && language.toLowerCase() !== "auto") form.set("language", language);
  const response = await fetch(`${config.transcribeUrl}/v1/audio/transcriptions`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
  });
  if (!response.ok) throw new Error(`Transcrição local falhou: ${response.status}`);
  const json = (await response.json()) as { text?: string };
  return json.text?.trim() || "";
}

export function createTranscriber(config: AppConfig, override?: Transcriber): Transcriber {
  if (override) return override;
  return async (audio, mimeType, options) => {
    if (config.transcribeUrl) {
      return transcribeLocal(config, audio, mimeType, options);
    }
    if (config.transcribeProvider === "deepgram") {
      if (!config.deepgramApiKey) throw new Error("DEEPGRAM_API_KEY ausente");
      const response = await fetch("https://api.deepgram.com/v1/listen?model=nova-2&language=pt-BR&smart_format=true", {
        method: "POST",
        headers: {
          Authorization: `Token ${config.deepgramApiKey}`,
          "Content-Type": mimeType || "audio/ogg",
        },
        body: new Uint8Array(audio),
        signal: AbortSignal.timeout(options?.timeoutMs ?? 120_000),
      });
      if (!response.ok) throw new Error(`Deepgram falhou: ${response.status}`);
      const json = (await response.json()) as {
        results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
      };
      return json.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || "";
    }

    if (config.transcribeProvider === "openai") {
      if (!config.openaiApiKey) throw new Error("OPENAI_API_KEY ausente");
      const form = new FormData();
      form.set("model", config.openaiTranscribeModel);
      form.set("language", "pt");
      form.set("file", new Blob([new Uint8Array(audio)], { type: mimeType || "audio/ogg" }), "audio.ogg");
      const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${config.openaiApiKey}` },
        body: form,
        signal: AbortSignal.timeout(options?.timeoutMs ?? 120_000),
      });
      if (!response.ok) throw new Error(`OpenAI falhou: ${response.status}`);
      const json = (await response.json()) as { text?: string };
      return json.text?.trim() || "";
    }

    return "";
  };
}

export async function transcribeAndDiscard(
  audio: Buffer,
  mimeType: string,
  transcriber: Transcriber,
  options?: TranscribeOptions,
): Promise<string> {
  try {
    return await transcriber(audio, mimeType, options);
  } finally {
    audio.fill(0);
  }
}
