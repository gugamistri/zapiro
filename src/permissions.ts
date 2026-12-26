import type { ChatPermission, PermissionMode } from "./config.js";

export interface ChatAccess {
  jid: string;
  isGroup: boolean;
  permission: ChatPermission;
}

export function canRead(mode: PermissionMode, chat: ChatAccess): boolean {
  if (chat.permission === "blocked") return false;
  if (mode === "allowlist") return chat.permission === "read" || chat.permission === "reply";
  return true;
}

export function canReply(chat: ChatAccess): boolean {
  return chat.permission === "reply";
}

export function initialPermission(isGroup: boolean): ChatPermission;
export function initialPermission(mode: PermissionMode, isGroup: boolean): ChatPermission;
export function initialPermission(_modeOrIsGroup: PermissionMode | boolean, _isGroup = false): ChatPermission {
  // Conversas individuais e grupos novos nascem em só leitura (envio sempre bloqueado).
  // O modo da conta é aceito por compatibilidade com a importação de contatos: em
  // ambos os modos (except_blocked e allowlist) a permissão inicial continua sendo "read".
  return "read";
}

export function permissionLabel(permission: ChatPermission): string {
  if (permission === "reply") return "Ler e enviar";
  if (permission === "read") return "Só leitura";
  return "Bloqueado";
}

export function normalizePermission(value: string): ChatPermission | null {
  if (value === "blocked" || value === "read" || value === "reply") return value;
  return null;
}
