import {
  digitsOnly,
  formatPhoneDisplay,
  isGroupJid,
  isLidJid,
  normalizeChatJid,
  phoneFromJid,
} from "./phone.js";
import { isDownloadableMedia } from "./wuzapi.js";

export const NAME_RANK_AGENDA = 1;
export const NAME_RANK_PUSH_MESSAGE = 2;
export const NAME_RANK_DISPLAY = 3;
export const NAME_RANK_PUSH_AGENDA = 4;

export interface IdentityGroupParticipant {
  phoneJid: string | null;
  lidJid: string | null;
  displayName: string | null;
}

export interface ApplyMentionsInput {
  text: string;
  mentionJids?: string[];
  groupMentionLabels?: string[];
  mentionAllHint?: boolean;
  groupJid?: string | null;
  ownerPhone?: string | null;
  ownerLid?: string | null;
  chatNames?: Map<string, string>;
}

export interface MentionsResult {
  text: string;
  mentions: string[];
  mentionIds: string[];
  mentionsMe: boolean;
  mentionsAll: boolean;
}

export interface LegacyPresentable {
  kind: string;
  text: string;
  contentType?: string | null;
  undecryptable?: boolean;
  media?: { url?: string; directPath?: string; mediaKey?: string; mimetype?: string; fileName?: string; seconds?: number } | null;
}

export interface PresentedLegacy {
  kind: string;
  text: string;
  readable: boolean;
  unsupported: boolean;
}

interface NameEntry {
  name: string;
  rank: number;
}

interface GroupState {
  participants: IdentityGroupParticipant[];
  fetchedAt: number;
}

interface UserIdentityState {
  pairs: Map<string, string>;
  names: Map<string, NameEntry>;
  groups: Map<string, GroupState>;
  knownPhones: Set<string>;
  lidNegativeAt: Map<string, number>;
  ownerPhone: string | null;
  ownerLid: string | null;
  ownerLidCheckedAt: number | null;
  ownerLidNegativeAt: number | null;
  lastTouchedAt: number;
}

export const OWNER_LID_TTL_MS = 15 * 60 * 1000;
/** Cache negativo de GET /user/lid/<telefone> quando o WuzAPI não conhece o LID. */
export const LID_NEGATIVE_TTL_MS = 30 * 60 * 1000;
export const OWNER_LID_NEGATIVE_TTL_MS = LID_NEGATIVE_TTL_MS;

function stateFor(map: Map<string, UserIdentityState>, userId: string): UserIdentityState {
  let state = map.get(userId);
  if (!state) {
    state = {
      pairs: new Map(),
      names: new Map(),
      groups: new Map(),
      knownPhones: new Set(),
      lidNegativeAt: new Map(),
      ownerPhone: null,
      ownerLid: null,
      ownerLidCheckedAt: null,
      ownerLidNegativeAt: null,
      lastTouchedAt: Date.now(),
    };
    map.set(userId, state);
  }
  return state;
}

/** Remove o sufixo " (você)" de nomes do chat consigo mesmo. */
export function stripSelfSuffix(name: string | null | undefined): string {
  return (name ?? "").trim().replace(/\s*\((?:você|voce)\)\s*$/i, "").trim();
}

/**
 * Nome utilizável em identidade: rejeita telefone puro e JIDs crus.
 * Evita que um pushName ou nome de agenda contenha "@lid" ou "@s.whatsapp.net".
 */
export function sanitizeIdentityName(value: string | null | undefined): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (
    lower.includes("@lid") ||
    lower.includes("@s.whatsapp.net") ||
    lower.includes("@g.us") ||
    lower.includes("@broadcast") ||
    lower.includes("@newsletter")
  ) {
    return null;
  }
  if (/^[\d+().\-\s]+$/.test(raw) && raw.replace(/\D/g, "").length >= 8) return null;
  const normalized = lower.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (normalized === "voce") return null;
  return raw;
}

function normalizeJid(value: string | null | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw || !raw.includes("@")) return "";
  return normalizeChatJid(raw);
}

function isPhoneJid(jid: string): boolean {
  return jid.toLowerCase().endsWith("@s.whatsapp.net");
}

function numericPart(jid: string | null | undefined): string {
  const normalized = normalizeJid(jid);
  if (!normalized) return "";
  const at = normalized.indexOf("@");
  return digitsOnly(at === -1 ? normalized : normalized.slice(0, at));
}

function lastFour(value: string): string {
  return value.length <= 4 ? value : value.slice(-4);
}

function phoneDigits(value: string | null | undefined): string | null {
  if (!value) return null;
  const phone = phoneFromJid(value);
  if (phone) return phone;
  if (value.includes("@")) return null;
  const digits = digitsOnly(value);
  if (digits.length >= 10 && digits.length <= 15) return digits;
  return null;
}

/** Compara telefones brasileiros aceitando a forma sem o nono dígito. */
function phonesEquivalent(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const brPair = (longer: string, shorter: string): boolean => {
    if (!longer.startsWith("55") || !shorter.startsWith("55")) return false;
    if (longer.length !== 13 || shorter.length !== 12) return false;
    // O nono dígito brasileiro é sempre "9"; não aceitar qualquer dígito extra.
    if (longer[4] !== "9") return false;
    return longer.slice(0, 4) + longer.slice(5) === shorter;
  };
  return brPair(a, b) || brPair(b, a);
}

/** Heurística compartilhada de menção geral: @all/@todos/@everyone no texto. */
export function hasAllMentionText(text: string): boolean {
  return /(^|[^\p{L}\p{N}_])@(all|todos|everyone)\b/iu.test(text);
}

function jidAliases(state: UserIdentityState, rawJid: string | null | undefined): string[] {
  const first = normalizeJid(rawJid);
  if (!first) return [];
  const out: string[] = [];
  const add = (jid: string): void => {
    if (jid && !out.includes(jid)) out.push(jid);
  };
  add(first);
  const seen = new Set<string>([first]);
  const queue = [first];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const pair = state.pairs.get(current);
    if (!pair || seen.has(pair)) continue;
    seen.add(pair);
    add(pair);
    queue.push(pair);
  }
  return out;
}

export type IdentityPairListener = (userId: string, lidJid: string, phoneJid: string) => void;

export class IdentityCache {
  private readonly users = new Map<string, UserIdentityState>();

  constructor(private readonly onPair?: IdentityPairListener) {}

  forgetUser(userId: string): void {
    this.users.delete(userId);
  }

  /**
   * Único ponto que grava pares no diretório em memória. Avisa o Store para que
   * pares relevantes para tags sejam persistidos em chat_tag_aliases.
   */
  private setPair(state: UserIdentityState, userId: string, lidJid: string, phoneJid: string): void {
    if (!lidJid || !phoneJid || lidJid === phoneJid) return;
    state.pairs.set(lidJid, phoneJid);
    state.pairs.set(phoneJid, lidJid);
    try {
      this.onPair?.(userId, lidJid, phoneJid);
    } catch {
      // Aviso auxiliar nunca pode interromper o aprendizado de identidade.
    }
  }

  /** Remove diretórios de contas sem atividade há mais que o TTL (memória temporária do processo). */
  pruneInactive(nowMs = Date.now(), ttlMs = OWNER_LID_TTL_MS): void {
    for (const [userId, state] of this.users) {
      if (nowMs - state.lastTouchedAt > ttlMs) this.users.delete(userId);
    }
  }

  private state(userId: string): UserIdentityState {
    const state = stateFor(this.users, userId);
    state.lastTouchedAt = Date.now();
    return state;
  }

  private notePhone(state: UserIdentityState, value: string | null | undefined): void {
    const digits = value ? phoneDigits(value) : null;
    if (digits) state.knownPhones.add(digits);
  }

  /** Registra um telefone conhecido (agenda/participante/menção) para buscar o LID sob demanda. */
  rememberPhone(userId: string, value: string | null | undefined): void {
    const digits = value ? phoneDigits(value) : null;
    if (!digits) return;
    this.notePhone(this.state(userId), digits);
  }

  /** Aprende um par LID <-> telefone (@s.whatsapp.net) nos dois sentidos. */
  rememberPair(userId: string, a: string | null | undefined, b: string | null | undefined): void {
    const first = normalizeJid(a);
    const second = normalizeJid(b);
    if (!first || !second || first === second) return;
    let lid: string;
    let phone: string;
    if (isLidJid(first) && isPhoneJid(second)) {
      lid = first;
      phone = second;
    } else if (isLidJid(second) && isPhoneJid(first)) {
      lid = second;
      phone = first;
    } else {
      return;
    }
    const state = this.state(userId);
    this.setPair(state, userId, lid, phone);
    const phoneDigitsValue = phoneFromJid(phone);
    if (phoneDigitsValue) {
      state.knownPhones.add(phoneDigitsValue);
      state.lidNegativeAt.delete(phoneDigitsValue);
    }
    if (state.ownerPhone && phoneFromJid(phone) === state.ownerPhone) {
      state.ownerLid = lid;
      state.ownerLidCheckedAt = Date.now();
      state.ownerLidNegativeAt = null;
    }
  }

  /** Retorna o outro identificador conhecido do par @lid <-> telefone, se houver. */
  aliasOf(userId: string, jid: string | null | undefined): string | null {
    const normalized = normalizeJid(jid);
    if (!normalized) return null;
    return this.users.get(userId)?.pairs.get(normalized) ?? null;
  }

  rememberName(userId: string, jid: string | null | undefined, name: string | null | undefined, rank: number): void {
    const normalized = normalizeJid(jid);
    const clean = sanitizeIdentityName(stripSelfSuffix(name));
    if (!normalized || !clean) return;
    if (isGroupJid(normalized) || normalized.endsWith("@broadcast") || normalized.endsWith("@newsletter")) return;
    const state = this.state(userId);
    if (isPhoneJid(normalized)) this.notePhone(state, normalized);
    const existing = state.names.get(normalized);
    if (!existing || rank <= existing.rank) {
      state.names.set(normalized, { name: clean, rank });
    }
  }

  rememberGroup(
    userId: string,
    groupJid: string,
    participants: Array<{ phoneJid?: string | null; lidJid?: string | null; displayName?: string | null }>,
    fetchedAt = Date.now(),
  ): void {
    const normalizedGroup = normalizeJid(groupJid);
    if (!normalizedGroup || !isGroupJid(normalizedGroup)) return;
    const state = this.state(userId);
    const cleaned: IdentityGroupParticipant[] = [];
    for (const participant of participants) {
      const phoneJid = normalizeJid(participant.phoneJid) || null;
      const lidJid = normalizeJid(participant.lidJid) || null;
      const displayName = sanitizeIdentityName(participant.displayName);
      if (phoneJid && isLidJid(phoneJid)) {
        if (lidJid) this.rememberPair(userId, lidJid, phoneJid);
      } else if (lidJid) {
        this.rememberPair(userId, phoneJid, lidJid);
      }
      if (phoneJid) this.notePhone(state, phoneJid);
      if (phoneJid) this.rememberName(userId, phoneJid, displayName, NAME_RANK_DISPLAY);
      if (lidJid) this.rememberName(userId, lidJid, displayName, NAME_RANK_DISPLAY);
      cleaned.push({ phoneJid, lidJid, displayName });
    }
    state.groups.set(normalizedGroup, { participants: cleaned, fetchedAt });
  }

  isGroupFresh(userId: string, groupJid: string, nowMs: number, ttlMs: number): boolean {
    const state = this.users.get(userId);
    const normalized = normalizeJid(groupJid);
    if (!state || !normalized) return false;
    const group = state.groups.get(normalized);
    if (!group) return false;
    return nowMs - group.fetchedAt < ttlMs;
  }

  participantsForGroup(userId: string, groupJid: string): IdentityGroupParticipant[] {
    const state = this.users.get(userId);
    const normalized = normalizeJid(groupJid);
    if (!state || !normalized) return [];
    return state.groups.get(normalized)?.participants ?? [];
  }

  rememberOwnerPhone(userId: string, phone: string | null | undefined): void {
    const digits = phone ? digitsOnly(phone) : "";
    if (digits.length < 10 || digits.length > 15) return;
    const state = this.state(userId);
    state.knownPhones.add(digits);
    if (state.ownerPhone === digits) return;
    state.ownerPhone = digits;
    state.ownerLid = null;
    state.ownerLidCheckedAt = null;
    state.ownerLidNegativeAt = null;
  }

  rememberOwnerLid(userId: string, phone: string | null | undefined, lid: string | null | undefined, nowMs = Date.now()): void {
    const state = this.state(userId);
    const normalizedLid = normalizeJid(lid);
    if (!normalizedLid || !isLidJid(normalizedLid)) return;
    const digits = phone ? digitsOnly(phone) : state.ownerPhone;
    if (digits && digits.length >= 10) {
      state.ownerPhone = digits;
      state.knownPhones.add(digits);
      this.setPair(state, userId, normalizedLid, normalizeChatJid(`${digits}@s.whatsapp.net`));
      state.lidNegativeAt.delete(digits);
    }
    state.ownerLid = normalizedLid;
    state.ownerLidCheckedAt = nowMs;
    state.ownerLidNegativeAt = null;
  }

  markOwnerLidNegative(userId: string, nowMs = Date.now()): void {
    const state = this.state(userId);
    state.ownerLidNegativeAt = nowMs;
  }

  shouldFetchOwnerLid(userId: string, nowMs = Date.now()): boolean {
    const state = this.users.get(userId);
    if (!state?.ownerPhone) return false;
    if (state.ownerLid && state.ownerLidCheckedAt != null && nowMs - state.ownerLidCheckedAt < OWNER_LID_TTL_MS) {
      return false;
    }
    if (state.ownerLidNegativeAt != null && nowMs - state.ownerLidNegativeAt < OWNER_LID_NEGATIVE_TTL_MS) {
      return false;
    }
    return true;
  }

  /** Aprende o LID de qualquer telefone conhecido (direção telefone -> LID). */
  rememberKnownLid(userId: string, phone: string | null | undefined, lid: string | null | undefined, nowMs = Date.now()): void {
    const digits = phone ? digitsOnly(phone) : "";
    const normalizedLid = normalizeJid(lid);
    if (digits.length < 10 || digits.length > 15 || !normalizedLid || !isLidJid(normalizedLid)) return;
    const state = this.state(userId);
    const phoneJid = normalizeChatJid(`${digits}@s.whatsapp.net`);
    state.knownPhones.add(digits);
    this.setPair(state, userId, normalizedLid, phoneJid);
    state.lidNegativeAt.delete(digits);
    if (state.ownerPhone === digits) {
      state.ownerLid = normalizedLid;
      state.ownerLidCheckedAt = nowMs;
      state.ownerLidNegativeAt = null;
    }
  }

  markKnownLidNegative(userId: string, phone: string | null | undefined, nowMs = Date.now()): void {
    const digits = phone ? digitsOnly(phone) : "";
    if (digits.length < 10 || digits.length > 15) return;
    const state = this.state(userId);
    state.knownPhones.add(digits);
    state.lidNegativeAt.set(digits, nowMs);
  }

  private hasLidForPhone(state: UserIdentityState, digits: string): boolean {
    if (state.ownerPhone === digits && state.ownerLid) return true;
    const phoneJid = normalizeChatJid(`${digits}@s.whatsapp.net`);
    const pair = state.pairs.get(phoneJid);
    return Boolean(pair && isLidJid(pair));
  }

  shouldFetchKnownLid(
    userId: string,
    phone: string,
    nowMs = Date.now(),
    negativeTtlMs = LID_NEGATIVE_TTL_MS,
  ): boolean {
    const state = this.users.get(userId);
    if (!state) return false;
    const digits = digitsOnly(phone);
    if (digits.length < 10 || digits.length > 15) return false;
    if (this.hasLidForPhone(state, digits)) return false;
    const negativeAt = state.lidNegativeAt.get(digits);
    if (negativeAt !== undefined && nowMs - negativeAt < negativeTtlMs) return false;
    return true;
  }

  /** Telefones conhecidos ainda sem LID e sem cache negativo ativo, na ordem em que apareceram. */
  phonesNeedingLid(
    userId: string,
    nowMs = Date.now(),
    negativeTtlMs = LID_NEGATIVE_TTL_MS,
  ): string[] {
    const state = this.users.get(userId);
    if (!state) return [];
    const out: string[] = [];
    for (const phone of state.knownPhones) {
      if (this.shouldFetchKnownLid(userId, phone, nowMs, negativeTtlMs)) out.push(phone);
    }
    return out;
  }

  ownerPhone(userId: string): string | null {
    return this.users.get(userId)?.ownerPhone ?? null;
  }

  ownerLid(userId: string): string | null {
    const state = this.users.get(userId);
    if (!state) return null;
    if (state.ownerLid) return state.ownerLid;
    if (!state.ownerPhone) return null;
    return state.pairs.get(normalizeChatJid(`${state.ownerPhone}@s.whatsapp.net`)) ?? null;
  }

  private chatNameFor(state: UserIdentityState, aliases: string[], chatNames?: Map<string, string>): string | null {
    if (!chatNames || chatNames.size === 0) return null;
    for (const alias of aliases) {
      const direct = chatNames.get(alias);
      const cleanDirect = sanitizeIdentityName(stripSelfSuffix(direct));
      if (cleanDirect) return cleanDirect;
      const digits = numericPart(alias);
      if (digits) {
        const byDigits = chatNames.get(digits);
        const cleanDigits = sanitizeIdentityName(stripSelfSuffix(byDigits));
        if (cleanDigits) return cleanDigits;
      }
    }
    return null;
  }

  private directoryName(
    state: UserIdentityState,
    aliases: string[],
    chats: Map<string, string> | undefined,
    predicate: (entry: NameEntry) => boolean,
  ): string | null {
    const names: string[] = [];
    for (const alias of aliases) {
      const entry = state.names.get(alias);
      if (entry && predicate(entry)) names.push(entry.name);
    }
    if (names.length > 0) return names[0] ?? null;
    if (predicate({ name: "", rank: NAME_RANK_AGENDA })) {
      // Chat 1:1 salvo tem a mesma prioridade da agenda.
      const fromChat = this.chatNameFor(state, aliases, chats);
      if (fromChat) return fromChat;
    }
    return null;
  }

  private formatKnownPhone(aliases: string[]): string | null {
    for (const alias of aliases) {
      if (!isPhoneJid(alias)) continue;
      const formatted = formatPhoneDisplay(alias);
      if (formatted) return formatted;
    }
    return null;
  }

  private fallbackUnknown(aliases: string[], rawJid?: string | null): string {
    let digits = "";
    for (const alias of aliases) {
      if (isLidJid(alias)) {
        digits = numericPart(alias);
        if (digits) break;
      }
    }
    if (!digits) {
      for (const alias of aliases) {
        digits = numericPart(alias);
        if (digits) break;
      }
    }
    if (!digits && rawJid) digits = digitsOnly(rawJid);
    return digits ? `Participante desconhecido (…${lastFour(digits)})` : "Participante desconhecido";
  }

  labelFor(
    userId: string,
    senderJid: string | null | undefined,
    senderAltJid: string | null | undefined,
    senderName: string | null | undefined,
    chatNames?: Map<string, string>,
  ): string {
    const state = this.state(userId);
    if (senderAltJid) this.rememberPair(userId, senderJid, senderAltJid);
    const raw = normalizeJid(senderJid) || normalizeJid(senderAltJid);
    const aliases = jidAliases(state, raw);
    if (senderAltJid) {
      for (const alias of jidAliases(state, senderAltJid)) {
        if (!aliases.includes(alias)) aliases.push(alias);
      }
    }
    return this.resolveLabelFromAliases(state, aliases, raw, chatNames, senderName);
  }

  private resolveLabelFromAliases(
    state: UserIdentityState,
    aliasesInput: string[],
    rawJid: string | null | undefined,
    chatNames: Map<string, string> | undefined,
    senderName: string | null | undefined,
  ): string {
    const aliases: string[] = [];
    const add = (jid: string): void => {
      if (jid && !aliases.includes(jid)) aliases.push(jid);
    };
    for (const alias of aliasesInput) {
      for (const expanded of jidAliases(state, alias)) add(expanded);
    }
    if (aliases.length === 0) {
      const clean = sanitizeIdentityName(senderName);
      if (clean) return clean;
      return this.fallbackUnknown([], rawJid);
    }
    const agenda = this.directoryName(state, aliases, chatNames, (entry) => entry.rank === NAME_RANK_AGENDA);
    if (agenda) return agenda;
    const pushMessage = sanitizeIdentityName(senderName);
    if (pushMessage) return pushMessage;
    const storedPush = this.directoryName(
      state,
      aliases,
      undefined,
      (entry) => entry.rank > NAME_RANK_AGENDA && entry.rank <= NAME_RANK_PUSH_MESSAGE,
    );
    if (storedPush) return storedPush;
    const display = this.directoryName(
      state,
      aliases,
      undefined,
      (entry) => entry.rank > NAME_RANK_PUSH_MESSAGE && entry.rank <= NAME_RANK_DISPLAY,
    );
    if (display) return display;
    const pushAgenda = this.directoryName(
      state,
      aliases,
      undefined,
      (entry) => entry.rank > NAME_RANK_DISPLAY && entry.rank <= NAME_RANK_PUSH_AGENDA,
    );
    if (pushAgenda) return pushAgenda;
    const phone = this.formatKnownPhone(aliases);
    if (phone) return phone;
    return this.fallbackUnknown(aliases, rawJid);
  }

  private resolveMentionLabel(userId: string, jid: string, chatNames?: Map<string, string>): string {
    const state = this.state(userId);
    return this.resolveLabelFromAliases(state, jidAliases(state, jid), jid, chatNames, null);
  }

  private knownAliasesByDigits(state: UserIdentityState, digits: string): string[] {
    const candidates = new Set<string>([`${digits}@lid`, `${digits}@s.whatsapp.net`]);
    for (const key of [...state.names.keys(), ...state.pairs.keys()]) {
      const numeric = numericPart(key);
      if (numeric === digits) candidates.add(key);
      else if (phoneFromJid(key) && phonesEquivalent(phoneFromJid(key), digits)) candidates.add(key);
    }
    const found: string[] = [];
    for (const candidate of candidates) {
      if (state.names.has(candidate) || state.pairs.has(candidate)) found.push(candidate);
    }
    return found;
  }

  private aliasesOverlap(state: UserIdentityState, left: string[], right: string[]): boolean {
    const leftSet = new Set<string>();
    const leftNumeric = new Set<string>();
    for (const alias of left) {
      for (const expanded of jidAliases(state, alias)) {
        leftSet.add(expanded);
        const numeric = numericPart(expanded);
        if (numeric) leftNumeric.add(numeric);
      }
    }
    for (const alias of right) {
      for (const expanded of jidAliases(state, alias)) {
        if (leftSet.has(expanded)) return true;
        const numeric = numericPart(expanded);
        if (numeric && leftNumeric.has(numeric)) return true;
        const phoneA = phoneFromJid(expanded);
        if (phoneA) {
          for (const leftAlias of leftSet) {
            if (phonesEquivalent(phoneA, phoneFromJid(leftAlias))) return true;
          }
        }
      }
    }
    return false;
  }

  private coversMostParticipants(
    state: UserIdentityState,
    groupJid: string | null | undefined,
    mentionIds: string[],
  ): boolean {
    if (!groupJid) return false;
    const normalizedGroup = normalizeJid(groupJid);
    if (!normalizedGroup) return false;
    const group = state.groups.get(normalizedGroup);
    if (!group || group.participants.length === 0) return false;
    const uniqueMentions = Array.from(new Set(mentionIds));
    if (uniqueMentions.length < 3) return false;
    // Conta cada pessoa uma única vez, ignorando entradas sem JID e deduplicando telefone/LID.
    const uniqueParticipants: Array<{ aliases: string[]; displayName: string | null }> = [];
    for (const participant of group.participants) {
      const aliases = [participant.phoneJid, participant.lidJid].filter((jid): jid is string => Boolean(jid));
      if (aliases.length === 0) continue;
      const displayName = sanitizeIdentityName(participant.displayName);
      const existing = uniqueParticipants.find(
        (item) =>
          this.aliasesOverlap(state, item.aliases, aliases) ||
          (displayName !== null && item.displayName !== null && item.displayName.toLowerCase() === displayName.toLowerCase()),
      );
      if (existing) {
        for (const alias of aliases) {
          if (!existing.aliases.includes(alias)) existing.aliases.push(alias);
        }
        if (!existing.displayName && displayName) existing.displayName = displayName;
        continue;
      }
      uniqueParticipants.push({ aliases, displayName });
    }
    if (uniqueParticipants.length === 0) return false;
    let matched = 0;
    for (const participant of uniqueParticipants) {
      if (participant.aliases.some((alias) => mentionIds.some((mention) => this.aliasesOverlap(state, [alias], [mention])))) {
        matched += 1;
      }
    }
    return matched > 0 && matched * 5 >= uniqueParticipants.length * 4;
  }

  private isOwnerMentioned(
    state: UserIdentityState,
    mentionIds: string[],
    ownerPhoneInput: string | null | undefined,
    ownerLidInput: string | null | undefined,
  ): boolean {
    if (mentionIds.length === 0) return false;
    const phone = (ownerPhoneInput ? phoneDigits(ownerPhoneInput) : null) ?? state.ownerPhone;
    const lid = normalizeJid(ownerLidInput) || this.ownerLidFromState(state, phone);
    const ownerAliases: string[] = [];
    if (phone) ownerAliases.push(normalizeChatJid(`${phone}@s.whatsapp.net`));
    if (lid) ownerAliases.push(lid);
    if (ownerAliases.length === 0) return false;
    return mentionIds.some((mention) => this.aliasesOverlap(state, [mention], ownerAliases));
  }

  private ownerLidFromState(state: UserIdentityState, phone: string | null): string | null {
    if (state.ownerLid) return state.ownerLid;
    if (!phone) return null;
    return state.pairs.get(normalizeChatJid(`${phone}@s.whatsapp.net`)) ?? null;
  }

  applyMentions(userId: string, input: ApplyMentionsInput): MentionsResult {
    const state = this.state(userId);
    const mentionIds = Array.from(
      new Set(
        (input.mentionJids ?? [])
          .map((jid) => normalizeJid(jid))
          .filter((jid) => Boolean(jid)),
      ),
    );
    const rawText = input.text ?? "";
    const textHasAll = hasAllMentionText(rawText);
    const mentionsAll =
      Boolean(input.mentionAllHint) ||
      textHasAll ||
      this.coversMostParticipants(state, input.groupJid, mentionIds);
    const mentionsMe =
      !mentionsAll && this.isOwnerMentioned(state, mentionIds, input.ownerPhone, input.ownerLid);

    const mentions: string[] = [];
    const addMention = (label: string | null | undefined): void => {
      const clean = (label ?? "").trim();
      if (!clean) return;
      if (!mentions.includes(clean)) mentions.push(clean);
    };

    const byDigits = new Map<string, string>();
    for (const mentionId of mentionIds) {
      this.notePhone(state, mentionId);
      const label = this.resolveMentionLabel(userId, mentionId, input.chatNames);
      addMention(label);
      for (const alias of jidAliases(state, mentionId)) {
        if (isPhoneJid(alias)) this.notePhone(state, alias);
        const numeric = numericPart(alias);
        if (numeric.length >= 5) byDigits.set(numeric, label);
      }
    }
    const labelForDigits = (digits: string): string | undefined => {
      const exact = byDigits.get(digits);
      if (exact) return exact;
      for (const [key, label] of byDigits) {
        if (phonesEquivalent(key, digits)) return label;
      }
      return undefined;
    };

    let text = rawText;
    if (mentionIds.length > 0) {
      if (byDigits.size > 0) {
        text = text.replace(/@(\d{5,})/g, (match, digits: string) => {
          const label = labelForDigits(digits);
          return label ? `@${label}` : match;
        });
      }
    } else if (text.includes("@")) {
      // Mensagens antigas sem mentionJids: troca só o que já está no diretório.
      text = text.replace(/@(\d{5,})/g, (match, digits: string) => {
        const known = this.knownAliasesByDigits(state, digits);
        if (known.length === 0) return match;
        const label = this.resolveMentionLabel(userId, known[0]!, input.chatNames);
        if (!label || label.startsWith("Participante desconhecido")) return match;
        addMention(label);
        return `@${label}`;
      });
    }

    for (const groupLabel of input.groupMentionLabels ?? []) {
      const cleanGroupLabel = sanitizeIdentityName(groupLabel);
      if (cleanGroupLabel) addMention(cleanGroupLabel);
    }
    if (mentionsAll) addMention("todos");

    return {
      text,
      mentions,
      mentionIds,
      mentionsMe,
      mentionsAll,
    };
  }
}

export function formatAudioClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${minutes}:${secs.toString().padStart(2, "0")}`;
}

function normalizeAlbumCount(value: string | null | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  const inner = raw.replace(/^\((.*)\)$/, "$1").trim();
  return inner ? ` (${inner})` : "";
}

const AUDIO_ATTEMPT_RE =
  /não conseguiu transcrever|transcrição indisponível|passa do limite de transcrição|servidor está ocupado/;

/**
 * Classificador único das frases de mídia, usado na gravação (events.ts) e na
 * leitura (presentLegacy). Monta a frase canônica a partir dos metadados.
 */
export function mediaPlaceholder(input: {
  kind: string;
  contentType?: string | null;
  text: string;
  media?: { url?: string; directPath?: string; mediaKey?: string; mimetype?: string; fileName?: string; seconds?: number } | null;
  caption?: string | null;
  fileName?: string | null;
  albumCount?: string | null;
}): { text: string; readable: boolean } {
  const kind = input.kind || "other";
  const text = (input.text ?? "").trim();
  const contentType = input.contentType ?? "";
  const isAlbum =
    kind === "other" &&
    (contentType === "albumMessage" || text.startsWith("[álbum"));

  if (isAlbum) {
    return {
      text: `[álbum — o Zapiro não consegue ler${normalizeAlbumCount(input.albumCount)}]`,
      readable: false,
    };
  }

  if (kind === "audio") {
    if (/^\[áudio\]\s+\S/.test(text)) return { text, readable: true };
    if (AUDIO_ATTEMPT_RE.test(text)) return { text, readable: false };
  }

  const media = input.media ?? null;
  const downloadable = isDownloadableMedia(media);
  const caption = (input.caption ?? "").trim();
  const legendSuffix = caption ? `; legenda: ${caption}` : "";

  if (kind === "audio") {
    if (downloadable) {
      const seconds = media?.seconds;
      const hasClock = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0;
      const clock = hasClock ? ` ${formatAudioClock(seconds)}` : "";
      return { text: `[áudio${clock} — use get_media para transcrever]`, readable: false };
    }
    return { text: "[áudio — o Zapiro não consegue ler]", readable: false };
  }

  if (kind === "image") {
    return downloadable
      ? { text: `[imagem — use get_media para ver${legendSuffix}]`, readable: false }
      : { text: `[imagem — o Zapiro não consegue ler${legendSuffix}]`, readable: false };
  }

  if (kind === "sticker") {
    return downloadable
      ? { text: `[figurinha — use get_media para ver${legendSuffix}]`, readable: false }
      : { text: `[figurinha — o Zapiro não consegue ler${legendSuffix}]`, readable: false };
  }

  if (kind === "video") {
    const isCircular = contentType === "ptvMessage" || text.startsWith("[vídeo circular");
    const label = isCircular ? "vídeo circular" : "vídeo";
    return downloadable
      ? { text: `[${label} — use get_media para ver os quadros e a transcrição${legendSuffix}]`, readable: false }
      : { text: `[${label} — o Zapiro não consegue ler${legendSuffix}]`, readable: false };
  }

  if (kind === "document") {
    const fileName = (input.fileName ?? media?.fileName ?? "").trim();
    if (downloadable) {
      const mimetype = (media?.mimetype ?? "").trim().toLowerCase();
      const isPdf = mimetype === "application/pdf" || fileName.toLowerCase().endsWith(".pdf");
      if (isPdf) {
        return {
          text: fileName
            ? `[documento PDF: ${fileName} — use get_media para ler${legendSuffix}]`
            : `[documento PDF — use get_media para ler${legendSuffix}]`,
          readable: false,
        };
      }
      if (mimetype.startsWith("text/")) {
        return {
          text: fileName
            ? `[documento: ${fileName} — use get_media para ler${legendSuffix}]`
            : `[documento — use get_media para ler${legendSuffix}]`,
          readable: false,
        };
      }
      return {
        text: fileName
          ? `[documento: ${fileName} — use get_media para ver os detalhes${legendSuffix}]`
          : `[documento — use get_media para ver os detalhes${legendSuffix}]`,
        readable: false,
      };
    }
    let body = "[documento — o Zapiro não consegue ler";
    if (fileName && fileName !== caption) body += `; arquivo: ${fileName}`;
    if (caption) body += `; legenda: ${caption}`;
    return { text: `${body}]`, readable: false };
  }

  return { text: input.text ?? "", readable: false };
}

function extractLegacyCaption(text: string): string {
  const match = /legenda:\s*([^\]]+)/.exec(text ?? "");
  return match?.[1]?.trim() ?? "";
}

function looksLikeFileName(value: string): boolean {
  return !/\s/.test(value) && /\.[A-Za-z0-9]{1,8}$/.test(value);
}

/**
 * Apresenta entradas do cache (inclusive antigas) com transparência e sem
 * regravar o payload. Para mídia, recalcula sempre a frase canônica a partir
 * dos metadados disponíveis; o ciphertext não muda.
 */
export function presentLegacy(message: LegacyPresentable): PresentedLegacy {
  const rawKind = message.kind || "other";
  let kind = rawKind;
  let text = (message.text ?? "").trimEnd();
  const rawText = message.text ?? "";

  if (text === "[mensagem apagada]") {
    return { kind: "other", text, readable: true, unsupported: false };
  }

  if (message.undecryptable || text.startsWith("[mensagem não descriptografada")) {
    return {
      kind: "unsupported",
      text: text.includes("não descriptografada")
        ? text
        : "[mensagem não descriptografada — o Zapiro não consegue ler]",
      readable: false,
      unsupported: true,
    };
  }

  if (rawKind === "unsupported") {
    return {
      kind: "unsupported",
      text: text || "[tipo de mensagem não suportado]",
      readable: false,
      unsupported: true,
    };
  }

  if (rawKind === "audio") {
    if (/^\[áudio\]\s+\S/.test(text.trim())) {
      return { kind: "audio", text, readable: true, unsupported: false };
    }
    if (text === "[áudio sem transcrição]") text = "[áudio — o Zapiro não conseguiu transcrever]";
    else if (text === "[áudio indisponível]") text = "[áudio — transcrição indisponível]";
    if (AUDIO_ATTEMPT_RE.test(text)) {
      return { kind: "audio", text, readable: false, unsupported: false };
    }
  }

  const isAlbum =
    rawKind === "other" &&
    (text.startsWith("[álbum") || message.contentType === "albumMessage");
  const isKnownMedia = ["image", "video", "document", "sticker", "audio"].includes(rawKind);

  if (isKnownMedia || isAlbum) {
    const trimmedText = rawText.trim();
    let caption = extractLegacyCaption(rawText);
    let fileName = (message.media?.fileName ?? "").trim();

    if (rawKind === "document") {
      const fileMatch = /arquivo:\s*([^;\]]+)/.exec(rawText);
      if (!fileName && fileMatch?.[1]) fileName = fileMatch[1].trim();
      if (!fileName) {
        const newName = /\[documento(?: PDF)?:\s*([^;\]]+?)\s+—\s+use get_media/.exec(rawText);
        if (newName?.[1]) fileName = newName[1].trim();
      }
      const bare = trimmedText && !trimmedText.startsWith("[") ? trimmedText : "";
      if (bare) {
        if (!caption && !looksLikeFileName(bare)) caption = bare;
        if (!fileName && looksLikeFileName(bare)) fileName = bare;
      }
    } else if (rawKind !== "audio") {
      if (!caption && trimmedText && !trimmedText.startsWith("[")) caption = trimmedText;
    }

    let albumCount: string | null = null;
    if (isAlbum) {
      const match = /\(([^()]*(?:imagens?|vídeos?)[^()]*)\)/.exec(rawText);
      albumCount = match?.[1] ?? null;
    }

    const placeholder = mediaPlaceholder({
      kind: rawKind,
      contentType: isAlbum ? "albumMessage" : message.contentType ?? null,
      text: rawText,
      media: isAlbum ? null : message.media ?? null,
      caption: rawKind === "audio" || isAlbum ? null : caption,
      fileName: rawKind === "document" ? fileName : null,
      albumCount,
    });
    // Preserva o marcador " (editada)" gravado depois do placeholder.
    const editedSuffix = rawText.trimEnd().endsWith(" (editada)") && !placeholder.text.endsWith(" (editada)")
      ? " (editada)"
      : "";
    return {
      kind: rawKind,
      text: `${placeholder.text}${editedSuffix}`,
      readable: placeholder.readable,
      unsupported: false,
    };
  }

  const alreadyTransparent =
    text.includes("o Zapiro não") ||
    text.startsWith("[tipo de mensagem não suportado") ||
    text.startsWith("[mensagem com conteúdo oculto");

  if (!alreadyTransparent) {
    if (rawKind === "other" && (text === "[mensagem]" || text === "[mensagem] (editada)")) {
      kind = "unsupported";
      text = text.endsWith("(editada)")
        ? "[tipo de mensagem não suportado] (editada)"
        : "[tipo de mensagem não suportado]";
    }
  }

  const readable = !(kind === "unsupported" || isAlbum || isKnownMedia);
  const unsupported = kind === "unsupported";
  return { kind, text, readable, unsupported };
}
