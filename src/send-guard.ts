import { createHash } from "node:crypto";
import type { ChatPermission } from "./config.js";

export class SendBlockedError extends Error {
  constructor(
    message: string,
    readonly code: "not_reply" | "unknown_chat" | "recipient_limit" | "media_recipient_limit",
  ) {
    super(message);
  }
}

export function normalizeMessageContent(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeMessageContent(text)).digest("hex");
}

export function assertCanSend(input: {
  chatExists: boolean;
  permission: ChatPermission | null;
  distinctRecipientsInWindow: number;
  alreadySentToThisChat: boolean;
  maxRecipients: number;
  /** Envio de mídia: usa a trava específica de 5 conversas por arquivo em 24h. */
  media?: boolean;
}): void {
  if (!input.chatExists) {
    throw new SendBlockedError(
      "Só é possível enviar para conversas que já existem no seu histórico.",
      "unknown_chat",
    );
  }
  if (input.permission !== "reply") {
    throw new SendBlockedError(
      "Envio bloqueado: libere este chat como Ler e responder no painel.",
      "not_reply",
    );
  }
  if (!input.alreadySentToThisChat && input.distinctRecipientsInWindow >= input.maxRecipients) {
    if (input.media) {
      throw new SendBlockedError(
        "Limite de 5 conversas para o mesmo arquivo em 24 horas.",
        "media_recipient_limit",
      );
    }
    throw new SendBlockedError(
      "Limite de 5 destinatários para a mesma mensagem nesta janela.",
      "recipient_limit",
    );
  }
}
