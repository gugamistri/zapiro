/**
 * Tags de conversas e grupos: limites, validação de nomes/cores, paleta fixa,
 * contraste WCAG e mensagens de erro canônicas.
 *
 * As regras aqui são a validação central; o painel e as tools MCP repetem os
 * mesmos limites de entrada, mas toda escrita no Store passa por estas funções.
 */

export const TAG_MAX_PER_USER = 40;
export const TAG_MAX_PER_CHAT = 8;
export const TAG_NAME_MAX_CODE_POINTS = 32;
export const TAG_NAME_MAX_RAW_LENGTH = 256;
export const TAG_FILTER_MAX = 8;
export const TAG_BULK_PANEL_MAX = 50;
export const TAG_BULK_MCP_MAX = 20;
export const TAG_WEBHOOK_FILTER_MAX = 40;
export const TAG_CLIENT_NAME_MAX = 120;

export type TagColorKey =
  | "slate"
  | "blue"
  | "teal"
  | "green"
  | "amber"
  | "orange"
  | "rose"
  | "violet";

export type TagStoredColorKey = TagColorKey | "custom";

export interface TagColorPaletteEntry {
  key: TagColorKey;
  label: string;
  bg: string;
  fg: string;
}

export interface TagColorValue {
  color_key: TagStoredColorKey;
  color_hex: string | null;
}

export interface TagColorPresentation {
  key: TagStoredColorKey;
  label: string;
  bg: string;
  fg: string;
  hex: string;
}

export const TAG_PALETTE: Record<TagColorKey, TagColorPaletteEntry> = {
  slate: { key: "slate", label: "Cinza", bg: "#E2E8F0", fg: "#1E293B" },
  blue: { key: "blue", label: "Azul", bg: "#DBEAFE", fg: "#1E3A8A" },
  teal: { key: "teal", label: "Verde-azulado", bg: "#CCFBF1", fg: "#115E59" },
  green: { key: "green", label: "Verde", bg: "#DCFCE7", fg: "#14532D" },
  amber: { key: "amber", label: "Amarelo", bg: "#FEF3C7", fg: "#78350F" },
  orange: { key: "orange", label: "Laranja", bg: "#FFEDD5", fg: "#7C2D12" },
  rose: { key: "rose", label: "Rosa", bg: "#FFE4E6", fg: "#881337" },
  violet: { key: "violet", label: "Roxo", bg: "#EDE9FE", fg: "#4C1D95" },
};

export const TAG_PALETTE_KEYS = Object.keys(TAG_PALETTE) as TagColorKey[];
export const TAG_PALETTE_LIST: TagColorPaletteEntry[] = TAG_PALETTE_KEYS.map((key) => TAG_PALETTE[key]);
export const TAG_COLORS: TagColorPaletteEntry[] = TAG_PALETTE_LIST;
export const TAG_HEX_RE = /^#[0-9A-F]{6}$/;
export const TAG_HEX_INPUT_RE = /^#[0-9a-fA-F]{6}$/;

export const TAG_ERROR_NAME_REQUIRED = "Informe o nome da tag.";
export const TAG_ERROR_NAME_INVALID = "O nome da tag é inválido.";
export const TAG_ERROR_NAME_TOO_LONG = "O nome da tag pode ter no máximo 32 caracteres.";
export const TAG_ERROR_COLOR_INVALID = "Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.";
export const TAG_ERROR_LIMIT_REACHED = "Limite de 40 tags atingido.";
export const TAG_ERROR_CHAT_LIMIT = "Esta conversa já tem 8 tags.";
export const TAG_ERROR_NOT_FOUND = "Tag não encontrada.";
export const TAG_ERROR_DUPLICATE = "Já existe uma tag com esse nome.";
export const TAG_ERROR_NO_CHATS = "Informe ao menos uma conversa.";
export const TAG_ERROR_TOO_MANY_MCP = "Envie no máximo 20 conversas por vez.";
export const TAG_ERROR_TOO_MANY_PANEL = "Envie no máximo 50 conversas por vez.";
export const TAG_ERROR_NO_TAGS = "Informe tags para adicionar ou remover.";
export const TAG_ERROR_ADD_REMOVE_OVERLAP = "Informe tags diferentes para adicionar ou remover.";
export const TAG_ERROR_CHAT_INVALID = "Chat bloqueado ou inexistente.";
export const TAG_ERROR_CHAT_TAGS_MISMATCH = "Esta conversa não corresponde às tags pedidas.";
export const TAG_ERROR_FILTER_INVALID = "Informe de 1 a 8 tags para filtrar.";
export const TAG_ERROR_MATCH_INVALID = "tags_match deve ser any ou all.";
export const TAG_ERROR_MATCH_WITHOUT_TAGS = "Informe as tags do filtro para usar tags_match.";
export const TAG_ERROR_ACTION_INVALID = "Ação inválida. Use create, rename, recolor ou delete.";
export const TAG_ERROR_IDENTIFIER = "Informe tag_id ou name, apenas um dos dois.";
export const TAG_ERROR_INVALID_DATA = "Dados de tags inválidos.";
export const TAG_ERROR_WEBHOOK_FILTER_DELETE =
  "Esta tag está no filtro do webhook. Remova-a do filtro no painel antes de excluir.";
export const TAG_ERROR_WEBHOOK_FILTER_LINK =
  "Esta tag é usada no filtro do webhook. Altere os vínculos dela no painel.";
export const TAG_ERROR_WEBHOOK_FILTER_INVALID = "O filtro de tags do webhook é inválido.";
export const TAG_ERROR_ASSISTANT_DISABLED = "O gerenciamento de tags pelo assistente está desativado no painel.";
export const TAG_ERROR_DISCONNECTED = "Conecte o WhatsApp antes de gerenciar tags.";
export const TAG_ERROR_SCOPE_READ = "Escopo insuficiente: whatsapp.read é necessário.";
export const TAG_ERROR_SCOPE_SEND = "Escopo insuficiente: whatsapp.send é necessário.";
export const TAG_ERROR_RATE_LIMIT = "Limite de alterações de tags atingido. Tente novamente mais tarde.";
export const TAG_ERROR_INTERNAL = "Não foi possível atualizar as tags agora. Tente novamente em instantes.";

export const TAG_ERROR_MESSAGES = {
  nameRequired: TAG_ERROR_NAME_REQUIRED,
  nameInvalid: TAG_ERROR_NAME_INVALID,
  nameTooLong: TAG_ERROR_NAME_TOO_LONG,
  colorInvalid: TAG_ERROR_COLOR_INVALID,
  limitReached: TAG_ERROR_LIMIT_REACHED,
  chatLimit: TAG_ERROR_CHAT_LIMIT,
  notFound: TAG_ERROR_NOT_FOUND,
  duplicate: TAG_ERROR_DUPLICATE,
  noChats: TAG_ERROR_NO_CHATS,
  tooManyMcp: TAG_ERROR_TOO_MANY_MCP,
  tooManyPanel: TAG_ERROR_TOO_MANY_PANEL,
  noTags: TAG_ERROR_NO_TAGS,
  addRemoveOverlap: TAG_ERROR_ADD_REMOVE_OVERLAP,
  chatInvalid: TAG_ERROR_CHAT_INVALID,
  chatTagsMismatch: TAG_ERROR_CHAT_TAGS_MISMATCH,
  filterInvalid: TAG_ERROR_FILTER_INVALID,
  matchInvalid: TAG_ERROR_MATCH_INVALID,
  matchWithoutTags: TAG_ERROR_MATCH_WITHOUT_TAGS,
  actionInvalid: TAG_ERROR_ACTION_INVALID,
  identifier: TAG_ERROR_IDENTIFIER,
  invalidData: TAG_ERROR_INVALID_DATA,
  webhookFilterDelete: TAG_ERROR_WEBHOOK_FILTER_DELETE,
  webhookFilterLink: TAG_ERROR_WEBHOOK_FILTER_LINK,
  webhookFilterInvalid: TAG_ERROR_WEBHOOK_FILTER_INVALID,
  assistantDisabled: TAG_ERROR_ASSISTANT_DISABLED,
  disconnected: TAG_ERROR_DISCONNECTED,
  scopeRead: TAG_ERROR_SCOPE_READ,
  scopeSend: TAG_ERROR_SCOPE_SEND,
  rateLimit: TAG_ERROR_RATE_LIMIT,
  internal: TAG_ERROR_INTERNAL,
} as const;

export type TagErrorCode =
  | "name_required"
  | "name_invalid"
  | "name_too_long"
  | "color_invalid"
  | "limit_reached"
  | "chat_limit"
  | "not_found"
  | "duplicate"
  | "no_chats"
  | "too_many_mcp"
  | "too_many_panel"
  | "no_tags"
  | "add_remove_overlap"
  | "chat_invalid"
  | "chat_tags_mismatch"
  | "filter_invalid"
  | "match_invalid"
  | "match_without_tags"
  | "action_invalid"
  | "identifier"
  | "invalid_data"
  | "webhook_filter_delete"
  | "webhook_filter_link"
  | "webhook_filter_invalid"
  | "assistant_disabled"
  | "disconnected"
  | "scope_read"
  | "scope_send"
  | "rate_limit"
  | "internal";

export class TagError extends Error {
  constructor(
    readonly code: TagErrorCode,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "TagError";
  }
}

export function isTagError(error: unknown): error is TagError {
  return error instanceof TagError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Valida e normaliza o nome exibido de uma tag. */
export function normalizeTagName(raw: unknown): string {
  if (raw === undefined || raw === null) {
    throw new TagError("name_required", TAG_ERROR_NAME_REQUIRED, 400);
  }
  if (typeof raw !== "string") {
    throw new TagError("name_invalid", TAG_ERROR_NAME_INVALID, 400);
  }
  if (raw.length > TAG_NAME_MAX_RAW_LENGTH) {
    throw new TagError("name_too_long", TAG_ERROR_NAME_TOO_LONG, 400);
  }
  const trimmed = raw.normalize("NFC").trim();
  if (!trimmed) {
    throw new TagError("name_required", TAG_ERROR_NAME_REQUIRED, 400);
  }
  if (/[\p{Cc}\p{Cf}<>]/u.test(trimmed)) {
    throw new TagError("name_invalid", TAG_ERROR_NAME_INVALID, 400);
  }
  const collapsed = trimmed.replace(/\s+/gu, " ");
  if ([...collapsed].length > TAG_NAME_MAX_CODE_POINTS) {
    throw new TagError("name_too_long", TAG_ERROR_NAME_TOO_LONG, 400);
  }
  if (!/[\p{L}\p{N}]/u.test(collapsed)) {
    throw new TagError("name_invalid", TAG_ERROR_NAME_INVALID, 400);
  }
  // Mesma regra de sanitizeChatName (src/store.ts): nome que é só telefone é recusado.
  if (/^[\d+().\-\s]+$/.test(collapsed) && collapsed.replace(/\D/g, "").length >= 8) {
    throw new TagError("name_invalid", TAG_ERROR_NAME_INVALID, 400);
  }
  return collapsed;
}

export function tagNameNormalized(name: string): string {
  return name.toLocaleLowerCase("pt-BR").normalize("NFC");
}

export interface ValidatedTagName {
  name: string;
  name_normalized: string;
}

export function validateTagName(raw: unknown): ValidatedTagName {
  const name = normalizeTagName(raw);
  return { name, name_normalized: tagNameNormalized(name) };
}

export function isTagColorKey(value: unknown): value is TagColorKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(TAG_PALETTE, value);
}

/** Valida a cor recebida (chave da paleta ou #RRGGBB) e devolve a forma persistida. */
export function validateTagColor(raw: unknown): TagColorValue {
  if (typeof raw !== "string") {
    throw new TagError("color_invalid", TAG_ERROR_COLOR_INVALID, 400);
  }
  if (isTagColorKey(raw)) {
    return { color_key: raw, color_hex: null };
  }
  if (TAG_HEX_INPUT_RE.test(raw)) {
    return { color_key: "custom", color_hex: raw.toUpperCase() };
  }
  throw new TagError("color_invalid", TAG_ERROR_COLOR_INVALID, 400);
}

/** Como validateTagColor, mas ausência/string vazia usa a cor padrão (slate). */
export function parseTagColorInput(raw: unknown): TagColorValue {
  if (raw === undefined || raw === null || raw === "") {
    return { color_key: "slate", color_hex: null };
  }
  return validateTagColor(raw);
}

function srgbChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const normalized = hex.toUpperCase();
  if (!TAG_HEX_RE.test(normalized)) {
    throw new TagError("color_invalid", TAG_ERROR_COLOR_INVALID, 400);
  }
  const r = parseInt(normalized.slice(1, 3), 16);
  const g = parseInt(normalized.slice(3, 5), 16);
  const b = parseInt(normalized.slice(5, 7), 16);
  return 0.2126 * srgbChannel(r) + 0.7152 * srgbChannel(g) + 0.0722 * srgbChannel(b);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Escolhe #000000 ou #FFFFFF com maior contraste WCAG para o fundo informado. */
export function contrastTextColor(backgroundHex: string): "#000000" | "#FFFFFF" {
  const luminance = relativeLuminance(backgroundHex);
  const contrastWithBlack = (luminance + 0.05) / 0.05;
  const contrastWithWhite = 1.05 / (luminance + 0.05);
  return contrastWithBlack >= contrastWithWhite ? "#000000" : "#FFFFFF";
}

/** Resolve a apresentação visual (fundo/texto/nome) de uma cor persistida. */
export function resolveTagColor(colorKey: unknown, colorHex?: string | null): TagColorPresentation {
  if (isTagColorKey(colorKey)) {
    const entry = TAG_PALETTE[colorKey];
    return { key: entry.key, label: entry.label, bg: entry.bg, fg: entry.fg, hex: entry.bg };
  }
  if (colorKey === "custom" && typeof colorHex === "string" && TAG_HEX_INPUT_RE.test(colorHex)) {
    const hex = colorHex.toUpperCase();
    return { key: "custom", label: "Personalizada", bg: hex, fg: contrastTextColor(hex), hex };
  }
  throw new TagError("color_invalid", TAG_ERROR_COLOR_INVALID, 400);
}

export type TagsMatchMode = "any" | "all";

export const TAG_FILTER_EMPTY = Object.freeze([]) as unknown as readonly string[];

/**
 * Valida filtro de tags (nomes ou ids como strings não vazias) e tags_match.
 * Devolve a lista normalizada; a resolução de ids/nomes fica para o Store.
 */
export function validateTagFilter(tags: unknown, tagsMatch?: unknown): { tags: string[]; match: TagsMatchMode } {
  if (tags === undefined && tagsMatch !== undefined) {
    throw new TagError("match_without_tags", TAG_ERROR_MATCH_WITHOUT_TAGS, 400);
  }
  if (!Array.isArray(tags) || tags.length === 0 || tags.length > TAG_FILTER_MAX) {
    throw new TagError("filter_invalid", TAG_ERROR_FILTER_INVALID, 400);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of tags) {
    if (typeof item !== "string" || !item.trim()) {
      throw new TagError("filter_invalid", TAG_ERROR_FILTER_INVALID, 400);
    }
    const value = item.trim();
    const key = tagNameNormalized(value);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(value);
    }
  }
  if (out.length === 0 || out.length > TAG_FILTER_MAX) {
    throw new TagError("filter_invalid", TAG_ERROR_FILTER_INVALID, 400);
  }
  if (tagsMatch === undefined) {
    return { tags: out, match: "any" };
  }
  if (tagsMatch !== "any" && tagsMatch !== "all") {
    throw new TagError("match_invalid", TAG_ERROR_MATCH_INVALID, 400);
  }
  return { tags: out, match: tagsMatch };
}

export function validateTagIdentifier(input: Record<string, unknown>): { tagId?: string; name?: string } {
  const rawId = input.tagId ?? input.tag_id;
  const rawName = input.name;
  const hasId = rawId !== undefined && rawId !== null && rawId !== "";
  const hasName = rawName !== undefined && rawName !== null && rawName !== "";
  if (hasId === hasName) {
    throw new TagError("identifier", TAG_ERROR_IDENTIFIER, 400);
  }
  if (hasId) {
    if (typeof rawId !== "string" || !rawId.trim()) {
      throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
    }
    return { tagId: rawId.trim() };
  }
  if (typeof rawName !== "string") {
    throw new TagError("invalid_data", TAG_ERROR_INVALID_DATA, 400);
  }
  return { name: normalizeTagName(rawName) };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}
