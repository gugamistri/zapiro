export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

export function normalizePhone(value: string): string {
  const digits = digitsOnly(value);
  if (digits.length < 10 || digits.length > 15) {
    throw new Error("Informe um número válido com DDI (10 a 15 dígitos).");
  }
  return digits;
}

export interface CountryOption {
  /** DDI, apenas dígitos (ex.: "55"). */
  code: string;
  flag: string;
  name: string;
  /** Comprimentos nacionais típicos, sem o DDI. */
  nationalLengths: number[];
}

/** Lista curada de países exibida no pareamento por código. */
export const COUNTRY_OPTIONS: CountryOption[] = [
  { code: "55", flag: "🇧🇷", name: "Brasil", nationalLengths: [10, 11] },
  { code: "351", flag: "🇵🇹", name: "Portugal", nationalLengths: [9] },
  { code: "1", flag: "🇺🇸", name: "EUA/Canadá", nationalLengths: [10] },
  { code: "51", flag: "🇵🇪", name: "Peru", nationalLengths: [9] },
  { code: "54", flag: "🇦🇷", name: "Argentina", nationalLengths: [10, 11] },
  { code: "56", flag: "🇨🇱", name: "Chile", nationalLengths: [9] },
  { code: "57", flag: "🇨🇴", name: "Colômbia", nationalLengths: [10] },
  { code: "52", flag: "🇲🇽", name: "México", nationalLengths: [10] },
  { code: "598", flag: "🇺🇾", name: "Uruguai", nationalLengths: [8] },
  { code: "595", flag: "🇵🇾", name: "Paraguai", nationalLengths: [9] },
  { code: "591", flag: "🇧🇴", name: "Bolívia", nationalLengths: [8] },
  { code: "593", flag: "🇪🇨", name: "Equador", nationalLengths: [9] },
  { code: "34", flag: "🇪🇸", name: "Espanha", nationalLengths: [9] },
  { code: "44", flag: "🇬🇧", name: "Reino Unido", nationalLengths: [10] },
  { code: "49", flag: "🇩🇪", name: "Alemanha", nationalLengths: [10, 11] },
  { code: "33", flag: "🇫🇷", name: "França", nationalLengths: [9] },
  { code: "39", flag: "🇮🇹", name: "Itália", nationalLengths: [9, 10] },
  { code: "41", flag: "🇨🇭", name: "Suíça", nationalLengths: [9] },
  { code: "31", flag: "🇳🇱", name: "Países Baixos", nationalLengths: [9] },
  { code: "81", flag: "🇯🇵", name: "Japão", nationalLengths: [10] },
  { code: "61", flag: "🇦🇺", name: "Austrália", nationalLengths: [9] },
];

export function findCountry(countryCode: string | null | undefined): CountryOption | null {
  const code = digitsOnly(countryCode ?? "");
  return COUNTRY_OPTIONS.find((country) => country.code === code) ?? null;
}

/**
 * Descobre o DDI de um telefone já completo (ex.: "351912345678" -> "351").
 * Sem número, retorna Brasil, que é o padrão da tela de conexão.
 *
 * Números com 10 ou 11 dígitos são tratados como o formato nacional antigo
 * (sem DDI), que é brasileiro. Isso evita ler "11999999999" como EUA/Canadá.
 * Só inferimos outro país quando o comprimento nacional bate exatamente com
 * um dos formatos típicos depois do DDI.
 */
export function inferCountryCode(phone: string | null | undefined): string {
  const digits = digitsOnly(phone ?? "");
  if (!digits) return "55";
  if (digits.length === 10 || digits.length === 11) return "55";
  const byLongestCode = [...COUNTRY_OPTIONS].sort((a, b) => b.code.length - a.code.length);
  for (const country of byLongestCode) {
    if (!digits.startsWith(country.code)) continue;
    const national = digits.slice(country.code.length);
    if (country.nationalLengths.includes(national.length)) return country.code;
  }
  return "55";
}

/**
 * Extrai a parte nacional de um telefone completo já salvo, para exibir no
 * campo ao lado do seletor de DDI. Ex.: ("55", "5511988880000") -> "11988800000".
 * Números que já vêm sem o DDI (ex.: o que o usuário digitou) são devolvidos
 * como estão, para nunca cortar dígitos digitados.
 */
export function nationalPhonePart(countryCode: string, fullPhone: string | null | undefined): string {
  const digits = digitsOnly(fullPhone ?? "");
  if (!digits) return "";
  const country = findCountry(countryCode);
  if (!country || !digits.startsWith(country.code)) return digits;

  const national = digits.slice(country.code.length);
  if (country.nationalLengths.includes(national.length)) {
    // DDI "1" com código de área inválido é quase sempre um número nacional
    // antigo que por acaso começa com 1; não corte os dígitos.
    if (country.code === "1" && !/^[2-9]/.test(national)) return digits;
    return national;
  }
  return digits;
}

function nationalLengthError(country: CountryOption): string {
  if (country.code === "55") {
    return "Confira o número: para +55 informe DDD + número.";
  }
  return `Confira o número: para +${country.code} informe ${country.nationalLengths.join(" ou ")} dígitos.`;
}

function hasTypicalNationalLength(country: CountryOption, national: string): boolean {
  return country.nationalLengths.includes(national.length);
}

/**
 * Remove o zero de tronco logo após o DDI quando o restante (sem o zero) tem
 * um comprimento nacional típico do país. Ex.: "+55 011 99999-9999" -> "11...".
 */
function withoutTrunkZeroAfterDdi(country: CountryOption, national: string): string | null {
  if (national.startsWith("0") && hasTypicalNationalLength(country, national.slice(1))) {
    return national.slice(1);
  }
  return null;
}

/** Número completo no formato DDI + nacional típico (ex.: 55 + 11 dígitos). */
function isCompleteWithCountryCode(country: CountryOption, digits: string): boolean {
  return digits.startsWith(country.code) && hasTypicalNationalLength(country, digits.slice(country.code.length));
}

/**
 * Reconhece um DDI conhecido de outro país colado com o número nacional já
 * completo (removendo eventual zero de tronco). O DDI "1" exige um código de
 * área válido (2-9), para não confundir "+11 99999-9999" com EUA.
 */
function internationalDigits(digits: string, selectedCode: string): string | null {
  const byLongestCode = [...COUNTRY_OPTIONS].sort((a, b) => b.code.length - a.code.length);
  for (const country of byLongestCode) {
    if (country.code === selectedCode || !digits.startsWith(country.code)) continue;
    let national = digits.slice(country.code.length);
    if (national.startsWith("0")) {
      const cleaned = withoutTrunkZeroAfterDdi(country, national);
      if (!cleaned) continue;
      national = cleaned;
    }
    if (!hasTypicalNationalLength(country, national)) continue;
    if (country.code === "1" && !/^[2-9]/.test(national)) continue;
    return country.code + national;
  }
  return null;
}

function composeNational(country: CountryOption, national: string): string {
  if (!national) {
    throw new Error("Informe o número do WhatsApp.");
  }
  if (!hasTypicalNationalLength(country, national)) {
    throw new Error(nationalLengthError(country));
  }
  return normalizePhone(country.code + national);
}

/**
 * Número colado com "+" ou "00". Pode ser um internacional de outro país ou
 * apenas um número nacional com o "+" do contato.
 */
function composePastedNumber(country: CountryOption, digits: string): string {
  // Já veio com o DDI selecionado, inclusive com zero de tronco logo depois.
  if (digits.startsWith(country.code)) {
    const national = digits.slice(country.code.length);
    const cleaned = withoutTrunkZeroAfterDdi(country, national);
    if (cleaned !== null) return normalizePhone(country.code + cleaned);
    if (hasTypicalNationalLength(country, national)) return normalizePhone(digits);
  }

  // DDI conhecido de outro país: respeita o número internacional colado,
  // mas ainda remove o zero de tronco logo depois do DDI.
  const international = internationalDigits(digits, country.code);
  if (international) return normalizePhone(international);

  // Sem DDI conhecido: se o conjunto parece nacional para o país selecionado,
  // usamos o país do seletor. Ex.: "+11 99999-9999" no Brasil.
  if (hasTypicalNationalLength(country, digits)) {
    return composeNational(country, digits);
  }
  return normalizePhone(digits);
}

/**
 * Número digitado sem "+"/"00", possivelmente com zero de tronco/operadora.
 */
function composePlainNumber(country: CountryOption, digits: string): string {
  // Já veio com o DDI selecionado, inclusive com zero de tronco logo depois.
  if (digits.startsWith(country.code)) {
    const national = digits.slice(country.code.length);
    const cleaned = withoutTrunkZeroAfterDdi(country, national);
    if (cleaned !== null) return normalizePhone(country.code + cleaned);
    if (hasTypicalNationalLength(country, national)) return normalizePhone(digits);
  }

  if (country.code === "55") {
    // "055 11 99999-9999": zero + DDI 55 + número já completo.
    const withoutLeadingZeros = digits.replace(/^0+/, "");
    if (withoutLeadingZeros !== digits && isCompleteWithCountryCode(country, withoutLeadingZeros)) {
      return normalizePhone(withoutLeadingZeros);
    }
    // "015 11 99999-9999" / "021 11 99999-9999": zero + 2 dígitos de operadora.
    const carrier = /^0\d{2}(\d{10,11})$/.exec(digits);
    return composeNational(country, carrier ? carrier[1]! : withoutLeadingZeros);
  }

  return composeNational(country, digits.replace(/^0+/, ""));
}

/**
 * Monta o número internacional (DDI + número nacional) a partir do país
 * escolhido e do que o usuário digitou. Funciona com ou sem "+" / "00".
 */
export function composePhone(countryCode: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Informe o número do WhatsApp.");
  }

  let digits = digitsOnly(trimmed);
  if (!digits) {
    throw new Error("Informe o número do WhatsApp.");
  }
  const startsWithPlus = trimmed.startsWith("+");
  const startsWithDoubleZero = !startsWithPlus && digits.startsWith("00");
  if (startsWithDoubleZero) digits = digits.slice(2);

  const country = findCountry(countryCode) ?? findCountry("55")!;
  return startsWithPlus || startsWithDoubleZero
    ? composePastedNumber(country, digits)
    : composePlainNumber(country, digits);
}

export function isGroupJid(jid: string): boolean {
  return jid.endsWith("@g.us");
}

/**
 * Status (status@broadcast), listas de transmissão (<id>@broadcast) e canais (@newsletter)
 * não são conversas nem grupos: o WhatsApp marca essas mensagens como IsGroup, mas elas
 * não devem aparecer nas abas Contatos/Grupos.
 */
export function isBroadcastJid(jid: string | null | undefined): boolean {
  const lower = (jid ?? "").trim().toLowerCase();
  return lower.endsWith("@broadcast") || lower.endsWith("@newsletter");
}

/**
 * Formata um telefone conhecido para exibição em PT-BR (ex.: "+55 11 99999-9999").
 * Retorna null para LID, grupo ou qualquer coisa fora de 10 a 15 dígitos. Nunca lança.
 */
export function formatPhoneDisplay(jidOrDigits: string | null | undefined): string | null {
  if (!jidOrDigits) return null;
  const raw = String(jidOrDigits).trim();
  if (!raw) return null;
  let digits: string | null;
  if (raw.includes("@")) {
    digits = phoneFromJid(raw);
  } else {
    const onlyDigits = digitsOnly(raw);
    digits = onlyDigits.length >= 10 && onlyDigits.length <= 15 ? onlyDigits : null;
  }
  if (!digits) return null;

  try {
    const countryCode = inferCountryCode(digits);
    const country = findCountry(countryCode) ?? findCountry("55")!;
    let national: string;
    if (country.code === "55") {
      if (digits.length === 10 || digits.length === 11) national = digits;
      else if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) {
        national = digits.slice(2);
      } else {
        return `+55 ${digits}`;
      }
      if (national.length === 11) {
        return `+55 ${national.slice(0, 2)} ${national.slice(2, 7)}-${national.slice(7)}`;
      }
      if (national.length === 10) {
        return `+55 ${national.slice(0, 2)} ${national.slice(2, 6)}-${national.slice(6)}`;
      }
      return `+55 ${national}`;
    }
    if (digits.startsWith(country.code)) {
      return `+${country.code} ${digits.slice(country.code.length)}`;
    }
    return `+${country.code} ${digits}`;
  } catch {
    return null;
  }
}

/** JID @lid é um identificador interno, não um telefone; não deve ser formatado como número. */
export function isLidJid(jid: string | null | undefined): boolean {
  return (jid ?? "").trim().toLowerCase().endsWith("@lid");
}

export function chatJidFromPhone(phone: string): string {
  return `${normalizePhone(phone)}@s.whatsapp.net`;
}

/**
 * Remove o sufixo de dispositivo (:12) de um JID do WhatsApp.
 * Ex.: "5511999998888:12@s.whatsapp.net" -> "5511999998888@s.whatsapp.net".
 */
export function normalizeChatJid(jid: string): string {
  const trimmed = jid.trim();
  const at = trimmed.indexOf("@");
  if (at === -1) return trimmed;
  const userPart = trimmed.slice(0, at);
  // O servidor é case-insensitive (@LID === @lid); normalizar evita duplicar
  // conversas e permite comparar com isLidJid() sem depender da origem.
  const server = trimmed.slice(at + 1).toLowerCase();
  const colon = userPart.indexOf(":");
  const cleanUser = colon === -1 ? userPart : userPart.slice(0, colon);
  return `${cleanUser}@${server}`;
}

/**
 * Extrai o telefone (10 a 15 dígitos) de um JID individual (@s.whatsapp.net)
 * ou de uma string numérica. Retorna null para grupos, @lid, @broadcast e @newsletter.
 */
export function phoneFromJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  const normalized = normalizeChatJid(jid);
  const at = normalized.indexOf("@");
  if (at !== -1) {
    const server = normalized.slice(at + 1).toLowerCase();
    if (server !== "s.whatsapp.net") return null;
  }
  const digits = digitsOnly(at === -1 ? normalized : normalized.slice(0, at));
  if (digits.length < 10 || digits.length > 15) return null;
  return digits;
}
