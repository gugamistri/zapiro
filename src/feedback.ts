/**
 * Feedback dos usuários e dos assistentes sobre o Zapiro.
 * Guarda só o e-mail da conta, o texto curto e metadados de origem. Nunca deve receber conteúdo de conversas.
 */

export const FEEDBACK_MAX_CHARS = 1000;
export const FEEDBACK_MAX_PER_HOUR = 5;
export const FEEDBACK_MAX_PER_DAY = 20;

export const FEEDBACK_SENTIMENTS = ["positive", "negative", "neutral"] as const;
export type FeedbackSentiment = (typeof FEEDBACK_SENTIMENTS)[number];
export type FeedbackSource = "mcp" | "panel";

export type FeedbackErrorCode = "empty" | "too_long" | "invalid_sentiment" | "rate_limited_hour" | "rate_limited_day" | "duplicate";

export const FEEDBACK_ERRORS: Record<FeedbackErrorCode, string> = {
  empty: "Escreva seu feedback antes de enviar.",
  too_long: `O feedback pode ter no máximo 1.000 caracteres. Resuma um pouco e envie de novo.`,
  invalid_sentiment: "Sentimento inválido: use positive, negative ou neutral.",
  rate_limited_hour: `Você já enviou muitos feedbacks na última hora (máximo de ${FEEDBACK_MAX_PER_HOUR}). Tente novamente mais tarde.`,
  rate_limited_day: `Você já enviou muitos feedbacks hoje (máximo de ${FEEDBACK_MAX_PER_DAY} por dia). Tente novamente amanhã.`,
  duplicate: "Você já enviou este mesmo feedback nas últimas 24 horas. Obrigado!",
};

export type FeedbackResult =
  | { ok: true; id: string }
  | { ok: false; code: FeedbackErrorCode; message: string };

export function feedbackError(code: FeedbackErrorCode): FeedbackResult {
  return { ok: false, code, message: FEEDBACK_ERRORS[code] };
}

/**
 * Remove caracteres de controle (mantém quebra de linha e tabulação), normaliza
 * quebras de linha e apara as pontas. Não altera o conteúdo visível.
 */
export function sanitizeFeedbackText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\uFEFF]/g, "")
    .trim();
}

/** Conta caracteres como o usuário vê (pontos de código), não unidades UTF-16. */
export function feedbackLength(text: string): number {
  return Array.from(text).length;
}

export function parseFeedbackSentiment(raw: unknown): { ok: true; value: FeedbackSentiment | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw === "string" && (FEEDBACK_SENTIMENTS as readonly string[]).includes(raw)) {
    return { ok: true, value: raw as FeedbackSentiment };
  }
  return { ok: false };
}

/** Valida o texto já sanitizado. */
export function validateFeedbackText(text: string): FeedbackErrorCode | null {
  if (text.length === 0) return "empty";
  if (feedbackLength(text) > FEEDBACK_MAX_CHARS) return "too_long";
  return null;
}
