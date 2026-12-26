import type { AppConfig } from "./config.js";

export type Transcriber = (audio: Buffer, mimeType: string) => Promise<string>;

export function createTranscriber(config: AppConfig, override?: Transcriber): Transcriber {
  if (override) return override;
  return async (audio, mimeType) => {
    if (config.transcribeProvider === "deepgram") {
      if (!config.deepgramApiKey) throw new Error("DEEPGRAM_API_KEY ausente");
      const response = await fetch("https://api.deepgram.com/v1/listen?model=nova-2&language=pt-BR&smart_format=true", {
        method: "POST",
        headers: {
          Authorization: `Token ${config.deepgramApiKey}`,
          "Content-Type": mimeType || "audio/ogg",
        },
        body: new Uint8Array(audio),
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
): Promise<string> {
  try {
    return await transcriber(audio, mimeType);
  } finally {
    audio.fill(0);
  }
}
