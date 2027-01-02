import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config.js";
import { isLidJid } from "../phone.js";

export { isLidJid };

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

/**
 * Hash curto e determinístico do conteúdo de um asset em `public/`.
 * Se o arquivo não existir (ex.: execução parcial), cai num valor seguro
 * para não derrubar a renderização das páginas.
 */
function assetHash(file: string): string {
  try {
    return createHash("sha256").update(readFileSync(join(PUBLIC_DIR, file))).digest("hex").slice(0, 10);
  } catch {
    return "dev";
  }
}

/** Versões calculadas uma única vez na inicialização do módulo (cache-busting). */
export const STYLES_CSS_VERSION = assetHash("styles.css");
export const APP_JS_VERSION = assetHash("app.js");

export function versionedAssetUrl(file: "styles.css" | "app.js"): string {
  const version = file === "styles.css" ? STYLES_CSS_VERSION : APP_JS_VERSION;
  return `/${file}?v=${version}`;
}

export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!
  ));
}

export const ICONS = {
  shield: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`,
  lock: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  eye: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>`,
  send: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>`,
  clock: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
  trash: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
  check: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`,
  x: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  alert: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  chat: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`,
  users: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  search: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`,
  refresh: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`,
  save: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>`,
  rotate: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/></svg>`,
  phone: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`,
  qr: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3z"/><path d="M20 14v.01"/><path d="M20 20h-6"/><path d="M17 17h3"/></svg>`,
  copy: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  bot: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8.01" y2="16"/><line x1="16" y1="16" x2="16.01" y2="16"/></svg>`,
  mic: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>`,
  database: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
  logout: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
  info: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`,
  user: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
  settings: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`,
  ban: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>`,
  listChecks: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/></svg>`,
  sliders: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`,
  eyeOff: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`,
  github: `<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.43-2.69 5.41-5.25 5.69.41.35.78 1.05.78 2.12 0 1.53-.01 2.76-.01 3.14 0 .31.21.67.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>`,
} as const;

export const OPEN_SOURCE_URL = "https://github.com/gugamistri/zapiro";

export function initialsOf(name: string): string {
  const clean = name.replace(/@.+$/, "").replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
  if (!clean) return "WA";
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

/**
 * O painel nunca expõe identidade completa. Nomes viram "Ma… Si…" (primeiros
 * caracteres de cada palavra) e telefones viram "5511••••88" (primeiros e
 * últimos dígitos). O HTML enviado ao navegador não contém o texto original.
 */
const MASK = "•";

export function obfuscateName(name: string | null | undefined): string {
  const raw = (name ?? "").replace(/@.+$/, "").replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
  if (!raw) return `Contato ${MASK}${MASK}${MASK}`;
  const words = raw.split(/\s+/).filter(Boolean).slice(0, 3);
  return words
    .map((word) => {
      const keep = Math.min(2, Math.max(1, Math.floor(word.length / 2)));
      return `${word.slice(0, keep)}…`;
    })
    .join(" ");
}

export function digitsOf(value: string): string {
  return value.replace(/@.+$/, "").replace(/\D/g, "");
}

/**
 * Telefone mascarado: mostra os 4 primeiros e os 4 últimos dígitos (ex.: 5511••••9999).
 * Números curtos (8 dígitos ou menos) mostram só os 2 primeiros e os 2 últimos;
 * com 4 dígitos ou menos, tudo fica oculto.
 */
export function obfuscatePhone(value: string): string {
  const digits = digitsOf(value);
  const hidden = `${MASK}${MASK}${MASK}${MASK}`;
  if (digits.length <= 4) return hidden;
  if (digits.length <= 8) return `${digits.slice(0, 2)}${hidden}${digits.slice(-2)}`;
  return `${digits.slice(0, 4)}${hidden}${digits.slice(-4)}`;
}

export function looksLikePhone(value: string | null | undefined): boolean {
  const raw = (value ?? "").trim();
  if (!raw) return false;
  return /^[+\d][\d\s().-]*$/.test(raw) && digitsOf(raw).length >= 8;
}

/**
 * Rótulo exibido no painel: nome completo do contato/grupo, ou o telefone
 * (ou identificador do grupo) mascarado (4 primeiros + 4 últimos dígitos)
 * quando não há nome.
 */
export function chatDisplayLabel(chat: { name: string | null; jid: string; is_group?: boolean }): string {
  const name = (chat.name ?? "").trim();
  // Nome de grupo é sempre exibido por completo, mesmo que seja só números.
  if (chat.is_group && name) return name;
  // Grupo sem assunto e sem nomes de participantes conhecidos: rótulo claro, nunca o ID mascarado.
  if (chat.is_group && !name && chat.jid.endsWith('@g.us')) return 'Grupo sem nome';
  // @lid é um identificador interno, nunca um telefone: sem nome, não inventa máscara.
  if ((!name || looksLikePhone(name)) && isLidJid(chat.jid)) return "Contato sem nome";
  if (!name || looksLikePhone(name)) return obfuscatePhone(name || chat.jid);
  return name;
}

/** Rótulo seguro para exibir: nome ofuscado ou telefone ofuscado. */
export function obfuscatedLabel(chat: { name: string | null; jid: string }): string {
  const name = (chat.name ?? "").trim();
  if (!name || looksLikePhone(name)) {
    if (isLidJid(chat.jid)) return "Contato sem nome";
    return obfuscatePhone(name || chat.jid);
  }
  return obfuscateName(name);
}

export function initialsFromLabel(label: string): string {
  const parts = label.split(/[\s…•]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  const first = parts[0] ?? "WA";
  return first.slice(0, 2).toUpperCase();
}

export function avatarColorIndex(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash % 6;
}

export function formatShortTime(value: Date | string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  }
  const diffDays = Math.floor((now.getTime() - date.getTime()) / (24 * 60 * 60 * 1000));
  if (diffDays === 1) return "Ontem";
  return date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}

export function formatDateTime(value: Date | string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const OG_IMAGE_PATH = "/assets/og-zapiro.jpg";
export const OG_IMAGE_ALT = "Zapiro — Seu WhatsApp no seu assistente de IA";

/**
 * Metadados de compartilhamento (Open Graph / Twitter Cards) e URL canônica.
 * Só as páginas públicas emitem essas tags; páginas do painel e de login não.
 */
export interface ShareMetadata {
  /** URL pública base (config.publicBaseUrl), sem barra final. */
  baseUrl: string;
  /** Caminho da página, começando com "/" (ex.: "/", "/seguranca"). */
  path: string;
  /** Título completo para compartilhamento e <title>; se omitido, usa "<title> — Zapiro". */
  title?: string;
}

function shareMetadataTags(share: ShareMetadata, description: string, fallbackTitle: string): string {
  const baseUrl = share.baseUrl.replace(/\/+$/, "");
  const path = share.path.startsWith("/") ? share.path : `/${share.path}`;
  const url = `${baseUrl}${path}`;
  const image = `${baseUrl}${OG_IMAGE_PATH}`;
  const title = share.title ?? fallbackTitle;
  const secureImage = image.startsWith("https://")
    ? `
  <meta property="og:image:secure_url" content="${esc(image)}">`
    : "";
  return `<link rel="canonical" href="${esc(url)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Zapiro">
  <meta property="og:locale" content="pt_BR">
  <meta property="og:url" content="${esc(url)}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:image" content="${esc(image)}">${secureImage}
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${esc(OG_IMAGE_ALT)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${esc(title)}">
  <meta name="twitter:description" content="${esc(description)}">
  <meta name="twitter:image" content="${esc(image)}">
  <meta name="twitter:image:alt" content="${esc(OG_IMAGE_ALT)}">`;
}

export function baseDocument(input: {
  title: string;
  description?: string;
  share?: ShareMetadata;
  body: string;
  bodyClass?: string;
  includeScript?: boolean;
}): string {
  const desc = input.description ?? "Conector privado de WhatsApp para agentes de IA com criptografia AES-256-GCM, controle de permissões por conversa e retenção curta.";
  const fallbackTitle = `${input.title} — Zapiro`;
  const documentTitle = input.share?.title ?? fallbackTitle;
  const shareTags = input.share ? `
  ${shareMetadataTags(input.share, desc, fallbackTitle)}` : "";
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(documentTitle)}</title>
  <meta name="description" content="${esc(desc)}">${shareTags}
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <script>
    // Avisos fechados no painel: aplica antes da primeira pintura para não piscar.
    (function () {
      var keys = ["permissionsIntro", "connectAssistantCta"];
      for (var i = 0; i < keys.length; i++) {
        try {
          if (localStorage.getItem("zapiro.dismissed." + keys[i]) === "1") {
            document.documentElement.setAttribute("data-dismissed-" + keys[i].replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), "");
          }
        } catch (e) {}
      }
    })();
  </script>
  <link rel="stylesheet" href="${versionedAssetUrl("styles.css")}">
</head>
<body${input.bodyClass ? ` class="${esc(input.bodyClass)}"` : ""}>
  ${input.body}
  ${input.includeScript ? `<script src="${versionedAssetUrl("app.js")}" defer></script>` : ""}
</body>
</html>`;
}

export function brandMarkup(href = "/"): string {
  return `<a class="brand" href="${esc(href)}">
    <span class="brand-mark"><img class="brand-logo-img" src="/assets/logo-128.png" width="128" height="128" alt="" decoding="async"></span>
    <span>Zapiro</span>
    <span class="brand-sub">Privado</span>
  </a>`;
}

export function publicFooter(config?: Pick<AppConfig, "controllerName" | "privacyContactEmail">): string {
  const controller = config?.controllerName ?? "Zapiro (self-hosted)";
  const email = config?.privacyContactEmail ?? "privacy@example.com";
  return `<footer class="site-footer">
    <div class="site-footer-inner">
      <div class="footer-top">
        <div class="stack-sm">
          ${brandMarkup("/")}
          <p class="small" style="color:#94a3b8;max-width:30rem;">
            Conecte seu WhatsApp ao seu assistente de IA com privacidade. Você escolhe, conversa por conversa, o que ele pode ver.
          </p>
        </div>
        <div class="footer-links">
          <a href="/">Início</a>
          <a href="/seguranca">Segurança</a>
          <a href="/privacidade">Política de Privacidade</a>
          <a href="/termos">Termos de Uso</a>
          <a href="${OPEN_SOURCE_URL}" target="_blank" rel="noopener noreferrer">Código aberto (GitHub)</a>
          <a href="/login">Entrar</a>
        </div>
      </div>
      <div class="footer-disclaimer">
        <span>
          <strong>Aviso importante:</strong> o Zapiro é um serviço independente e não é afiliado, endossado ou patrocinado pela Meta Platforms ou pelo WhatsApp. Utiliza uma conexão não oficial com o WhatsApp, o que envolve risco de restrição ou bloqueio do número. Leia os <a href="/termos#api-nao-oficial" style="color:#fcd34d;">Termos de Uso</a>.
        </span>
        <span>${esc(controller)} · <a href="mailto:${esc(email)}" style="color:#cbd5e1;">${esc(email)}</a></span>
      </div>
    </div>
  </footer>`;
}

export function publicLayout(input: {
  title: string;
  description?: string;
  active?: "home" | "security" | "privacy" | "terms" | "login";
  isLoggedIn?: boolean;
  config?: Pick<AppConfig, "controllerName" | "privacyContactEmail" | "publicBaseUrl">;
  /** Caminho público da página; quando informado junto com config.publicBaseUrl, emite canonical + Open Graph. */
  path?: string;
  /** Título completo (marca primeiro) para <title> e og:title. */
  shareTitle?: string;
  body: string;
  includeScript?: boolean;
}): string {
  const active = input.active;
  const cta = input.isLoggedIn
    ? `<a class="btn btn-on-dark btn-sm" href="/">Abrir painel</a>`
    : `<a class="btn btn-on-dark btn-sm" href="/login">Entrar</a>`;
  const header = `<header class="site-header">
    <div class="site-header-inner">
      ${brandMarkup("/")}
      <nav class="site-nav" aria-label="Navegação principal">
        <a class="nav-link${active === "home" ? " active" : ""}" href="/">Início</a>
        <a class="nav-link${active === "security" ? " active" : ""}" href="/seguranca">Segurança</a>
        <a class="nav-link${active === "privacy" ? " active" : ""}" href="/privacidade">Privacidade</a>
        <a class="nav-link${active === "terms" ? " active" : ""}" href="/termos">Termos</a>
        ${cta}
      </nav>
    </div>
  </header>`;
  const baseUrl = input.config?.publicBaseUrl;
  const share: ShareMetadata | undefined = input.path && baseUrl
    ? { baseUrl, path: input.path, title: input.shareTitle }
    : undefined;
  return baseDocument({
    title: input.title,
    description: input.description,
    share,
    includeScript: input.includeScript,
    body: `${header}<main>${input.body}</main>${publicFooter(input.config)}`,
  });
}

export function unofficialApiCallout(compact = false): string {
  if (compact) {
    return `<div class="callout callout-warn" role="note">
      ${ICONS.alert}
      <div>
        <strong>Integração não oficial do WhatsApp — conheça os riscos</strong>
        Este conector usa uma integração não oficial (protocolo do WhatsApp Web), não a API oficial da Meta. Há risco de desconexão ou bloqueio do número. Consulte os <a href="/termos#api-nao-oficial">Termos de Uso</a>.
      </div>
    </div>`;
  }
  return `<div class="callout callout-warn" role="note">
    ${ICONS.alert}
    <div>
      <strong>Transparência: uso de API não oficial e risco de bloqueio do número</strong>
      O Zapiro não é afiliado à Meta ou ao WhatsApp e conecta sua conta através de uma integração não oficial baseada no protocolo WhatsApp Web. Como qualquer ferramenta não oficial, <strong>existe risco de desconexão, suspensão temporária ou banimento do número</strong> caso a Meta detecte atividade automatizada incomum ou violações dos termos do WhatsApp.
      <br>
      Para reduzir esse risco, impomos travas fixas no servidor (envio apenas onde você liberar, somente em conversas já existentes e limite de 5 destinatários para a mesma mensagem em 24h). Recomendamos uso pessoal, moderado e consciente — evite disparos repetitivos ou mensagens frias. Leia os detalhes nos <a href="/termos#api-nao-oficial">Termos de Uso</a>.
    </div>
  </div>`;
}
