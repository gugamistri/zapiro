import { promises as dns } from "node:dns";
import https from "node:https";
import type { LookupFunction } from "node:net";

export const OUTBOUND_WEBHOOK_MAX_URL_LENGTH = 2048;

export const OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES = {
  empty: "Informe a URL do webhook.",
  notHttps: "A URL do webhook deve começar com https://.",
  tooLong: "A URL do webhook é longa demais.",
  credentials: "A URL do webhook não pode conter usuário ou senha.",
  invalid: "A URL do webhook é inválida.",
  blocked: "Não é permitido usar endereço local, privado ou reservado no webhook.",
  dns: "Não foi possível resolver o endereço do webhook. Verifique a URL.",
} as const;

export type OutboundWebhookUrlErrorCode = keyof typeof OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES;

export class OutboundWebhookUrlError extends Error {
  constructor(
    readonly code: OutboundWebhookUrlErrorCode,
    message: string = OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES[code],
  ) {
    super(message);
    this.name = "OutboundWebhookUrlError";
  }
}

export class OutboundWebhookTimeoutError extends Error {
  override name = "TimeoutError";
  constructor() {
    super("Tempo esgotado ao chamar o receptor.");
  }
}

export type OutboundWebhookDnsResult = string | { address: string; family?: number };
export type OutboundWebhookDnsResolver = (hostname: string) => Promise<OutboundWebhookDnsResult[] | OutboundWebhookDnsResult>;

export async function defaultOutboundWebhookDnsResolver(hostname: string): Promise<string[]> {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => row.address);
}

function parseIPv4(value: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
}

function isBlockedIPv4(parts: number[]): boolean {
  const [a, b, c, d] = parts as [number, number, number, number];
  const value = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  const inRange = (base: string, prefix: number): boolean => {
    const baseParts = parseIPv4(base)!;
    const baseValue = ((baseParts[0]! << 24) | (baseParts[1]! << 16) | (baseParts[2]! << 8) | baseParts[3]!) >>> 0;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) === (baseValue & mask);
  };
  return (
    inRange("0.0.0.0", 8) ||
    inRange("10.0.0.0", 8) ||
    inRange("100.64.0.0", 10) ||
    inRange("127.0.0.0", 8) ||
    inRange("169.254.0.0", 16) ||
    inRange("172.16.0.0", 12) ||
    inRange("192.0.0.0", 24) ||
    inRange("192.0.2.0", 24) ||
    inRange("192.168.0.0", 16) ||
    inRange("198.18.0.0", 15) ||
    inRange("198.51.100.0", 24) ||
    inRange("203.0.113.0", 24) ||
    inRange("224.0.0.0", 4) ||
    inRange("240.0.0.0", 4) ||
    value === 0xffffffff
  );
}

function parseIPv6Groups(value: string, allowIPv4Tail: boolean): number[] | null {
  if (value === "") return [];
  const tokens = value.split(":");
  const out: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.includes(".")) {
      if (!allowIPv4Tail || index !== tokens.length - 1) return null;
      const v4 = parseIPv4(token);
      if (!v4) return null;
      out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
    out.push(parseInt(token, 16));
  }
  return out;
}

function parseIPv6(raw: string): { bytes: number[]; hasZone: boolean } | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (!value.includes(":")) return null;
  let hasZone = false;
  const zoneIndex = value.indexOf("%");
  if (zoneIndex >= 0) {
    hasZone = true;
    value = value.slice(0, zoneIndex);
  }
  const doubleColon = value.indexOf("::");
  if (doubleColon >= 0 && value.indexOf("::", doubleColon + 2) >= 0) return null;
  let groups: number[];
  if (doubleColon >= 0) {
    const headStr = value.slice(0, doubleColon);
    const tailStr = value.slice(doubleColon + 2);
    const head = parseIPv6Groups(headStr, false);
    const tail = parseIPv6Groups(tailStr, true);
    if (!head || !tail) return null;
    if (head.length + tail.length >= 8) return null;
    groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
  } else {
    const parsed = parseIPv6Groups(value, true);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }
  const bytes: number[] = [];
  for (const group of groups) {
    bytes.push((group >> 8) & 0xff, group & 0xff);
  }
  return { bytes, hasZone };
}

function isBlockedIPv6(raw: string): boolean {
  const parsed = parseIPv6(raw);
  if (!parsed) return true;
  if (parsed.hasZone) return true;
  const { bytes } = parsed;
  // IPv4-mapped (::ffff:0:0/96) e IPv4-compatible (::/96): reclassifica o IPv4 embutido.
  const firstTenZero = bytes.slice(0, 10).every((byte) => byte === 0);
  if (firstTenZero && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIPv4([bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!]);
  }
  if (bytes.slice(0, 12).every((byte) => byte === 0)) {
    return isBlockedIPv4([bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!]);
  }
  if (bytes.every((byte) => byte === 0)) return true;
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0 && bytes[4] === 0 && bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0 && bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 0 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1) {
    return true;
  }
  // ::1
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  // fc00::/7 (unique local)
  if ((bytes[0]! & 0xfe) === 0xfc) return true;
  // fe80::/10 (link-local)
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true;
  // ff00::/8 (multicast)
  if (bytes[0] === 0xff) return true;
  // 2001:db8::/32 (documentation)
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
  return false;
}

/** true para IP local, privado, reservado, multicast, IPv6 local e IPv4 embutido nesses casos. */
export function isBlockedOutboundWebhookIp(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (value.includes("%")) return true;
  const unbracketed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  const v4 = parseIPv4(unbracketed);
  if (v4) return isBlockedIPv4(v4);
  if (unbracketed.includes(":")) return isBlockedIPv6(unbracketed);
  return true;
}

export interface ParsedOutboundWebhookUrl {
  url: URL;
  hostname: string;
  literalIp: string | null;
}

/**
 * Validação sintática: HTTPS, tamanho, sem credenciais, host obrigatório e sem
 * nomes locais/internos. Literais de IP são classificados na hora.
 */
export function parseOutboundWebhookUrl(raw: string): ParsedOutboundWebhookUrl {
  const value = String(raw ?? "").trim();
  if (!value) throw new OutboundWebhookUrlError("empty");
  if (value.length > OUTBOUND_WEBHOOK_MAX_URL_LENGTH) throw new OutboundWebhookUrlError("tooLong");
  if (!/^https:\/\//i.test(value)) throw new OutboundWebhookUrlError("notHttps");
  const authority = /^https:\/\/([^/?#]*)/i.exec(value)?.[1] ?? "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OutboundWebhookUrlError("invalid");
  }
  if (url.protocol !== "https:") throw new OutboundWebhookUrlError("notHttps");
  if (url.username || url.password || authority.includes("@")) throw new OutboundWebhookUrlError("credentials");
  const rawHostname = url.hostname.toLowerCase();
  if (!rawHostname) throw new OutboundWebhookUrlError("invalid");
  const unbracketed = rawHostname.startsWith("[") && rawHostname.endsWith("]")
    ? rawHostname.slice(1, -1)
    : rawHostname;
  if (!unbracketed) throw new OutboundWebhookUrlError("invalid");
  if (unbracketed.includes(":")) {
    if (!parseIPv6(unbracketed)) throw new OutboundWebhookUrlError("invalid");
    if (isBlockedOutboundWebhookIp(unbracketed)) throw new OutboundWebhookUrlError("blocked");
    return { url, hostname: unbracketed, literalIp: unbracketed };
  }
  if (parseIPv4(unbracketed)) {
    if (isBlockedOutboundWebhookIp(unbracketed)) throw new OutboundWebhookUrlError("blocked");
    return { url, hostname: unbracketed, literalIp: unbracketed };
  }
  const host = unbracketed.replace(/\.$/, "");
  if (!host) throw new OutboundWebhookUrlError("invalid");
  if (!host.includes(".")) throw new OutboundWebhookUrlError("blocked");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new OutboundWebhookUrlError("blocked");
  }
  return { url, hostname: host, literalIp: null };
}

export interface ResolvedOutboundWebhookUrl extends ParsedOutboundWebhookUrl {
  addresses: string[];
}

/**
 * Resolve DNS A/AAAA (all + verbatim) e só aceita se todos os endereços
 * resolvidos forem públicos. Qualquer endereço bloqueado recusa a URL inteira.
 */
export async function resolveOutboundWebhookUrl(
  raw: string,
  options: { resolver?: OutboundWebhookDnsResolver } = {},
): Promise<ResolvedOutboundWebhookUrl> {
  const parsed = parseOutboundWebhookUrl(raw);
  if (parsed.literalIp) return { ...parsed, addresses: [parsed.literalIp] };
  const resolver = options.resolver ?? defaultOutboundWebhookDnsResolver;
  let results: Array<string | { address: string; family?: number }>;
  try {
    const resolved = await resolver(parsed.hostname);
    results = Array.isArray(resolved) ? resolved : [resolved];
  } catch {
    throw new OutboundWebhookUrlError("dns");
  }
  const addresses: string[] = [];
  for (const item of results) {
    const address = (typeof item === "string" ? item : item?.address ?? "").trim();
    if (!address) continue;
    if (isBlockedOutboundWebhookIp(address)) throw new OutboundWebhookUrlError("blocked");
    if (!addresses.includes(address)) addresses.push(address);
  }
  if (addresses.length === 0) throw new OutboundWebhookUrlError("dns");
  return { ...parsed, addresses };
}

export interface OutboundWebhookHttpRequest {
  url: URL;
  addresses: string[];
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface OutboundWebhookHttpResponse {
  status: number;
}

export type OutboundWebhookTransport = (request: OutboundWebhookHttpRequest) => Promise<OutboundWebhookHttpResponse>;

function pinnedLookup(addresses: string[]): LookupFunction {
  const entries = addresses.map((address) => ({
    address,
    family: address.includes(":") ? 6 : 4,
  }));
  return ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const opts = typeof options === "object" && options !== null ? (options as { all?: boolean }) : {};
    if (opts.all) {
      callback(null, entries);
      return;
    }
    const first = entries[0]!;
    callback(null, first.address, first.family);
  }) as unknown as LookupFunction;
}

/**
 * Pedido HTTPS real: usa somente os IPs já validados no lookup (sem nova resolução
 * do sistema), não segue redirecionamentos e não lê o corpo da resposta além de
 * um teto curto.
 */
export const defaultOutboundWebhookTransport: OutboundWebhookTransport = (request) =>
  new Promise<OutboundWebhookHttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    let req: ReturnType<typeof https.request>;
    const timer = setTimeout(() => {
      const error = new OutboundWebhookTimeoutError();
      finish(() => reject(error));
      req?.destroy(error);
    }, request.timeoutMs);
    const headers: Record<string, string> = {
      ...request.headers,
      "Content-Length": String(Buffer.byteLength(request.body, "utf8")),
    };
    try {
      req = https.request(
        request.url,
        {
          method: "POST",
          headers,
          lookup: pinnedLookup(request.addresses),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          let total = 0;
          const complete = (): void => finish(() => resolve({ status }));
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > 1024) {
              res.destroy();
              complete();
            }
          });
          res.on("end", complete);
          res.on("error", (error) => {
            if (settled) return;
            finish(() => reject(error));
          });
        },
      );
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    req.on("error", (error) => {
      if (settled) return;
      finish(() => reject(error));
    });
    req.end(request.body);
  });
