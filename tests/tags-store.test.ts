import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store, type ChatRow } from "../src/store.js";
import {
  contrastRatio,
  contrastTextColor,
  normalizeTagName,
  resolveTagColor,
  TAG_COLORS,
  TAG_ERROR_ADD_REMOVE_OVERLAP,
  TAG_ERROR_ASSISTANT_DISABLED,
  TAG_ERROR_CHAT_INVALID,
  TAG_ERROR_CHAT_LIMIT,
  TAG_ERROR_COLOR_INVALID,
  TAG_ERROR_DISCONNECTED,
  TAG_ERROR_DUPLICATE,
  TAG_ERROR_FILTER_INVALID,
  TAG_ERROR_IDENTIFIER,
  TAG_ERROR_INVALID_DATA,
  TAG_ERROR_LIMIT_REACHED,
  TAG_ERROR_MATCH_INVALID,
  TAG_ERROR_MATCH_WITHOUT_TAGS,
  TAG_ERROR_NAME_INVALID,
  TAG_ERROR_NAME_REQUIRED,
  TAG_ERROR_NAME_TOO_LONG,
  TAG_ERROR_NO_CHATS,
  TAG_ERROR_NO_TAGS,
  TAG_ERROR_NOT_FOUND,
  TAG_ERROR_TOO_MANY_MCP,
  TAG_ERROR_TOO_MANY_PANEL,
  TAG_ERROR_WEBHOOK_FILTER_DELETE,
  TAG_ERROR_WEBHOOK_FILTER_LINK,
  TAG_FILTER_MAX,
  TAG_MAX_PER_USER,
  TAG_PALETTE,
  TagError,
  tagNameNormalized,
  validateTagColor,
  validateTagFilter,
} from "../src/tags.js";
import { createTranscriber } from "../src/transcribe.js";
import { disconnectAndWipe } from "../src/wipe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const PHONE = "5511999999999";
const OWNER_LID = "200000000000002@lid";
const LID_A = "300000000000001@lid";
const PHONE_A = "5511911111111@s.whatsapp.net";
const LID_B = "300000000000002@lid";
const PHONE_B = "5511922222222@s.whatsapp.net";
const CHAT_A = "5511911111111@s.whatsapp.net";
const CHAT_B = "5511922222222@s.whatsapp.net";

interface Ctx {
  db: Db;
  store: Store;
  wuz: FakeWuzapi;
  cache: MemoryMessageCache;
}
let ctx: Ctx;

beforeEach(async () => {
  const db = await createPgliteDb();
  await migrate(db);
  await migrate(db);
  const wuz = new FakeWuzapi();
  const cache = new MemoryMessageCache();
  const config = loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://127.0.0.1:3000",
    MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
    TRANSCRIBE_PROVIDER: "none",
  });
  const store = new Store(db, config, wuz, createTranscriber(config), cache);
  ctx = { db, store, wuz, cache };
});

afterEach(async () => {
  await ctx.db.close();
});

async function seedConnected(email: string, phone = PHONE) {
  const user = await ctx.store.ensureUser(email);
  await startPhonePairing(ctx.store, ctx.store.config, user.id, phone);
  await ctx.db.query(
    "UPDATE wa_accounts SET status = 'connected', webhook_secret_hash = $2 WHERE user_id = $1",
    [user.id, sha256Hex("segredo-" + user.id)],
  );
  ctx.wuz.lidByPhone.set(phone, OWNER_LID);
  return user;
}

async function seedChat(userId: string, jid: string, isGroup = false) {
  await ctx.store.upsertChat(userId, { jid, isGroup, name: "Conversa " + jid.slice(0, 6), at: new Date() });
}

async function expectTagError(promise: Promise<unknown>, message: string, code?: string) {
  try {
    await promise;
    throw new Error("era para falhar com: " + message);
  } catch (error) {
    expect(error).toBeInstanceOf(TagError);
    const tagError = error as TagError;
    expect(tagError.message).toBe(message);
    if (code) expect(tagError.code).toBe(code);
  }
}

function expectTagErrorSync(fn: () => unknown, message: string, code?: string) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TagError);
  const tagError = caught as TagError;
  expect(tagError.message).toBe(message);
  if (code) expect(tagError.code).toBe(code);
}

describe("validação de nomes, paleta e contraste", () => {
  it("normaliza nome e recusa vazios, tipos errados, longos, controles, invisíveis, tags vazias e telefone", () => {
    expect(normalizeTagName("  Família   de   Casa  ")).toBe("Família de Casa");
    expect(tagNameNormalized("FAMÍLIA")).toBe("família");

    expect(() => normalizeTagName(undefined)).toThrow(TAG_ERROR_NAME_REQUIRED);
    expect(() => normalizeTagName(null)).toThrow(TAG_ERROR_NAME_REQUIRED);
    expect(() => normalizeTagName("")).toThrow(TAG_ERROR_NAME_REQUIRED);
    expect(() => normalizeTagName("   ")).toThrow(TAG_ERROR_NAME_REQUIRED);
    expect(() => normalizeTagName(42)).toThrow(TAG_ERROR_NAME_INVALID);
    expect(() => normalizeTagName({ name: "x" })).toThrow(TAG_ERROR_NAME_INVALID);
    expect(() => normalizeTagName("a".repeat(33))).toThrow(TAG_ERROR_NAME_TOO_LONG);
    expect(() => normalizeTagName("😀".repeat(33))).toThrow(TAG_ERROR_NAME_TOO_LONG);
    expect([...normalizeTagName("😀" + "b".repeat(31))].length).toBe(32);
    expect(() => normalizeTagName("x".repeat(257))).toThrow(TAG_ERROR_NAME_TOO_LONG);

    for (const bad of [
      "sem\u0000controle",
      "linha\nnova",
      "tab\tinterna",
      "invisível\u200B",
      "bidi\u202Etexto",
      "<script>",
      "nome > outro",
      "!!!",
      "---",
      "(11) 98888-7777",
      "+55 11 98888-7777",
    ]) {
      expect(() => normalizeTagName(bad)).toThrow(TAG_ERROR_NAME_INVALID);
    }
    expect(normalizeTagName("a!")).toBe("a!");
  });

  it("valida paleta fixa de 8 cores, hex personalizado e contraste WCAG", () => {
    expect(TAG_COLORS).toHaveLength(8);
    const expected = {
      slate: ["Cinza", "#E2E8F0", "#1E293B"],
      blue: ["Azul", "#DBEAFE", "#1E3A8A"],
      teal: ["Verde-azulado", "#CCFBF1", "#115E59"],
      green: ["Verde", "#DCFCE7", "#14532D"],
      amber: ["Amarelo", "#FEF3C7", "#78350F"],
      orange: ["Laranja", "#FFEDD5", "#7C2D12"],
      rose: ["Rosa", "#FFE4E6", "#881337"],
      violet: ["Roxo", "#EDE9FE", "#4C1D95"],
    } as const;
    for (const [key, [label, bg, fg]] of Object.entries(expected)) {
      const entry = TAG_PALETTE[key as keyof typeof TAG_PALETTE];
      expect(entry.label).toBe(label);
      expect(entry.bg).toBe(bg);
      expect(entry.fg).toBe(fg);
      expect(resolveTagColor(key, null)).toMatchObject({ label, bg, fg });
    }
    expect(validateTagColor("#a1b2c3")).toEqual({ color_key: "custom", color_hex: "#A1B2C3" });
    expect(resolveTagColor("custom", "#A1B2C3")).toMatchObject({ key: "custom", bg: "#A1B2C3", label: "Personalizada" });
    for (const bad of ["#fff", "#GGGGGG", "red", "custom", "", 123, null]) {
      expect(() => validateTagColor(bad)).toThrow(TAG_ERROR_COLOR_INVALID);
    }
    expect(contrastTextColor("#FFFFFF")).toBe("#000000");
    expect(contrastTextColor("#000000")).toBe("#FFFFFF");
    for (const hex of ["#FFFFFF", "#000000", "#777777", "#ABCDEF", "#115E59", "#FEF3C7", "#FF0000"]) {
      const fg = contrastTextColor(hex);
      expect(contrastRatio(hex, fg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("valida filtro: exige tags para tags_match, aceita só any/all e deduplica sem caixa", () => {
    expect(validateTagFilter(["Família", "família", "FAMÍLIA", "Trabalho"])).toEqual({
      tags: ["Família", "Trabalho"],
      match: "any",
    });
    expect(validateTagFilter(["Tag", "tag"], "all")).toEqual({ tags: ["Tag"], match: "all" });
    expect(validateTagFilter(["Tag"], "any")).toEqual({ tags: ["Tag"], match: "any" });
    expect(validateTagFilter(["Tag"])).toEqual({ tags: ["Tag"], match: "any" });
    expectTagErrorSync(
      () => validateTagFilter(undefined, "any"),
      TAG_ERROR_MATCH_WITHOUT_TAGS,
      "match_without_tags",
    );
    expectTagErrorSync(
      () => validateTagFilter(undefined, null),
      TAG_ERROR_MATCH_WITHOUT_TAGS,
      "match_without_tags",
    );
    expectTagErrorSync(() => validateTagFilter(undefined), TAG_ERROR_FILTER_INVALID, "filter_invalid");
    expectTagErrorSync(() => validateTagFilter(["Tag"], null), TAG_ERROR_MATCH_INVALID, "match_invalid");
    expectTagErrorSync(() => validateTagFilter(["Tag"], "some"), TAG_ERROR_MATCH_INVALID, "match_invalid");
  });
});

describe("Store: CRUD, unicidade, origem e atividade do assistente", () => {
  it("cria, lista, renomeia (inclusive só caixa), recolore e exclui com validações", async () => {
    const user = await seedConnected("crud@example.com");
    await seedChat(user.id, CHAT_A);

    await expectTagError(ctx.store.createTag(user.id, { name: "" }), TAG_ERROR_NAME_REQUIRED);
    await expectTagError(ctx.store.createTag(user.id, { name: "ok", color: "rosa" }), TAG_ERROR_COLOR_INVALID);

    const created = await ctx.store.createTag(user.id, { name: "  Família   Nova ", color: "rose" });
    expect(created.created).toBe(true);
    expect(created.tag).toMatchObject({
      name: "Família Nova",
      name_normalized: "família nova",
      color_key: "rose",
      color_hex: null,
      created_by: "user",
      updated_by: "user",
    });
    const tagId = created.tag.id;

    await expectTagError(ctx.store.createTag(user.id, { name: "família nova" }), TAG_ERROR_DUPLICATE);

    const idempotent = await ctx.store.createTag(user.id, {
      name: "FAMÍLIA NOVA",
      color: "blue",
      idempotent: true,
    });
    expect(idempotent.created).toBe(false);
    expect(idempotent.tag.id).toBe(tagId);
    expect(idempotent.tag.color_key).toBe("rose");
    expect(idempotent.colorMismatch).toBe(true);

    const idempotentNoColor = await ctx.store.createTag(user.id, {
      name: "família nova",
      idempotent: true,
    });
    expect(idempotentNoColor.created).toBe(false);
    expect(idempotentNoColor.colorMismatch).toBe(false);
    const idempotentEmptyColor = await ctx.store.createTag(user.id, {
      name: "família nova",
      color: "",
      idempotent: true,
    });
    expect(idempotentEmptyColor.colorMismatch).toBe(false);

    const lowerDistinct = await ctx.store.createTag(user.id, { name: "familia nova" });
    expect(lowerDistinct.tag.name_normalized).toBe("familia nova");

    const renamed = await ctx.store.renameTag(user.id, { tagId, newName: "FAMÍLIA NOVA" });
    expect(renamed.changed).toBe(true);
    expect(renamed.tag.name).toBe("FAMÍLIA NOVA");
    expect(renamed.tag.name_normalized).toBe("família nova");

    const same = await ctx.store.renameTag(user.id, { tagId, newName: "FAMÍLIA NOVA" });
    expect(same.changed).toBe(false);

    await expectTagError(
      ctx.store.renameTag(user.id, { tagId, newName: "Familia Nova" }),
      TAG_ERROR_DUPLICATE,
    );
    const renamedByName = await ctx.store.renameTag(user.id, { name: "Familia Nova", newName: "Trabalho" });
    expect(renamedByName.tag.name).toBe("Trabalho");

    await expectTagError(
      ctx.store.renameTag(user.id, { tagId, name: "Trabalho", newName: "Outra" }),
      TAG_ERROR_IDENTIFIER,
    );
    await expectTagError(ctx.store.deleteTag(user.id, {}), TAG_ERROR_IDENTIFIER);
    await expectTagError(ctx.store.deleteTag(user.id, { tagId: "nao-existe" }), TAG_ERROR_NOT_FOUND);

    const recolored = await ctx.store.recolorTag(user.id, { tagId, color: "#a1b2c3" });
    expect(recolored.changed).toBe(true);
    expect(recolored.tag).toMatchObject({ color_key: "custom", color_hex: "#A1B2C3" });
    const sameColor = await ctx.store.recolorTag(user.id, { tagId, color: "#A1B2C3" });
    expect(sameColor.changed).toBe(false);
    await expectTagError(ctx.store.recolorTag(user.id, { tagId, color: "" }), TAG_ERROR_COLOR_INVALID);

    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [tagId] });
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((tag) => tag.name)).toEqual(["FAMÍLIA NOVA"]);

    await ctx.db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ($1, 'https://hooks.example.test/x', 'segredo')",
      [user.id],
    );
    await ctx.db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2)", [user.id, tagId]);
    await expectTagError(
      ctx.store.deleteTag(user.id, { tagId }),
      TAG_ERROR_WEBHOOK_FILTER_DELETE,
    );
    await ctx.db.query("DELETE FROM outbound_webhook_tags WHERE user_id = $1", [user.id]);

    const deleted = await ctx.store.deleteTag(user.id, { tagId });
    expect(deleted.deleted).toBe(true);
    expect(deleted.affectedChats).toBe(1);
    expect(await ctx.store.listTags(user.id)).toHaveLength(1);
    expect(await ctx.store.getChatTags(user.id, CHAT_A)).toEqual([]);
  });

  it("registra atividade do assistente só em mudança efetiva e respeita a opção do painel", async () => {
    const user = await seedConnected("assist@example.com");
    await seedChat(user.id, CHAT_A);
    expect(await ctx.store.getAssistantTagsEnabled(user.id)).toBe(true);

    await ctx.store.setAssistantTagsEnabled(user.id, false);
    await expectTagError(
      ctx.store.createTag(user.id, { name: "Pessoal", origin: "assistant", clientName: "Agente" }),
      TAG_ERROR_ASSISTANT_DISABLED,
    );
    await ctx.store.setAssistantTagsEnabled(user.id, true);

    const created = await ctx.store.createTag(user.id, {
      name: "Pessoal",
      color: "teal",
      origin: "assistant",
      clientName: "Agente X",
    });
    expect(created.tag).toMatchObject({
      created_by: "assistant",
      created_by_client_name: "Agente X",
      updated_by: "assistant",
    });
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "create",
      changed_count: 1,
      client_name: "Agente X",
    });

    await ctx.store.renameTag(user.id, { tagId: created.tag.id, newName: "Pessoal", origin: "assistant", clientName: "Agente X" });
    await ctx.store.recolorTag(user.id, { tagId: created.tag.id, color: "teal", origin: "assistant", clientName: "Agente X" });
    expect((await ctx.store.getAssistantTagActivity(user.id))?.action).toBe("create");

    await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      add: [created.tag.id],
      origin: "assistant",
      clientName: "Agente X",
    });
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "assign",
      changed_count: 1,
      client_name: "Agente X",
    });

    // Operação sem efeito não atualiza a atividade.
    const noop = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      add: [created.tag.id],
      origin: "assistant",
      clientName: "Outro",
    });
    expect(noop.updated).toBe(0);
    expect((await ctx.store.getAssistantTagActivity(user.id))?.client_name).toBe("Agente X");

    await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      remove: ["pessoal"],
      origin: "assistant",
      clientName: "Agente Y",
    });
    expect(await ctx.store.getAssistantTagActivity(user.id)).toMatchObject({
      action: "remove",
      changed_count: 1,
      client_name: "Agente Y",
    });
  });

  it("limita 40 tags e serializa duas criações concorrentes na última vaga", async () => {
    const user = await seedConnected("limite@example.com");
    for (let i = 0; i < 39; i += 1) {
      await ctx.db.query(
        `INSERT INTO tags (id, user_id, name, name_normalized, color_key)
         VALUES ($1, $2, $3, $4, 'slate')`,
        [`tag-${i}`, user.id, `Tag ${i}`, `tag ${i}`],
      );
    }
    const results = await Promise.allSettled([
      ctx.store.createTag(user.id, { name: "Vaga A" }),
      ctx.store.createTag(user.id, { name: "Vaga B" }),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as TagError).message).toBe(TAG_ERROR_LIMIT_REACHED);
    expect(await ctx.store.listTags(user.id)).toHaveLength(40);

    // Criação idempotente de tag existente retorna antes de verificar o limite.
    const existing = await ctx.store.createTag(user.id, { name: "Tag 0", idempotent: true });
    expect(existing.created).toBe(false);
    expect(existing.tag.id).toBe("tag-0");
    await expectTagError(ctx.store.createTag(user.id, { name: "Tag 0" }), TAG_ERROR_DUPLICATE);
    await expectTagError(ctx.store.createTag(user.id, { name: "Vaga C" }), TAG_ERROR_LIMIT_REACHED);
  });

  it("isola tags e conversas entre usuários em rename, recolor, delete e assign", async () => {
    const userA = await seedConnected("isolamento-a@example.com", PHONE);
    const userB = await seedConnected("isolamento-b@example.com", "5511933333333");
    await seedChat(userA.id, CHAT_A);
    await seedChat(userB.id, CHAT_B);
    const tagA = (await ctx.store.createTag(userA.id, { name: "De A", color: "rose" })).tag;
    const tagB = (await ctx.store.createTag(userB.id, { name: "De B" })).tag;
    await ctx.store.assignChatTags(userA.id, { chatJids: [CHAT_A], add: [tagA.id] });

    await expectTagError(
      ctx.store.renameTag(userB.id, { tagId: tagA.id, newName: "Invadida" }),
      TAG_ERROR_NOT_FOUND,
    );
    await expectTagError(
      ctx.store.recolorTag(userB.id, { tagId: tagA.id, color: "blue" }),
      TAG_ERROR_NOT_FOUND,
    );
    await expectTagError(ctx.store.deleteTag(userB.id, { tagId: tagA.id }), TAG_ERROR_NOT_FOUND);
    await expectTagError(
      ctx.store.assignChatTags(userB.id, { chatJids: [CHAT_B], add: [tagA.id] }),
      TAG_ERROR_NOT_FOUND,
    );
    await expectTagError(
      ctx.store.assignChatTags(userB.id, { chatJids: [CHAT_A], add: [tagB.id] }),
      TAG_ERROR_CHAT_INVALID,
    );
    await expectTagError(
      ctx.store.assignChatTags(userB.id, { chatJids: [CHAT_A], add: [tagA.id] }),
      TAG_ERROR_NOT_FOUND,
    );

    const tagsA = await ctx.store.listTags(userA.id);
    expect(tagsA).toHaveLength(1);
    expect(tagsA[0]).toMatchObject({ id: tagA.id, name: "De A", color_key: "rose" });
    expect((await ctx.store.getChatTags(userA.id, CHAT_A)).map((tag) => tag.id)).toEqual([tagA.id]);
    expect(await ctx.store.getChatTags(userB.id, CHAT_B)).toEqual([]);
    const linksB = await ctx.db.query("SELECT 1 FROM chat_tags WHERE user_id = $1", [userB.id]);
    expect(linksB.rows).toHaveLength(0);
  });
});

describe("Store: vínculos de conversas com tags", () => {
  async function createTags(userId: string, count: number, prefix = "T") {
    const tags = [];
    for (let i = 0; i < count; i += 1) {
      tags.push((await ctx.store.createTag(userId, { name: `${prefix}${i}` })).tag);
    }
    return tags;
  }

  it("aplica lote tudo-ou-nada, remove antes de adicionar, limite 8 e interseção add/remove", async () => {
    const user = await seedConnected("vinculos@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, CHAT_B);
    const tags = await createTags(user.id, 10);

    const assigned = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      add: [tags[0]!.id, tags[1]!.name],
    });
    expect(assigned.addedLinks).toBe(2);
    expect(assigned.removedLinks).toBe(0);
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((tag) => tag.name)).toEqual(["T0", "T1"]);

    // Repetir tag via nome ou id não duplica vínculo nem altera contagem.
    const again = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      add: ["t0"],
    });
    expect(again.updated).toBe(0);
    expect(again.unchanged).toBe(1);
    expect(again.addedLinks).toBe(0);

    await expectTagError(
      ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: ["T0"], remove: ["t0"] }),
      TAG_ERROR_ADD_REMOVE_OVERLAP,
    );
    await expectTagError(
      ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [], remove: [] }),
      TAG_ERROR_NO_TAGS,
    );
    await expectTagError(
      ctx.store.assignChatTags(user.id, { chatJids: [], add: [tags[2]!.id] }),
      TAG_ERROR_NO_CHATS,
    );

    // Preenche 8 tags em B e tenta lote A+B com nona tag: nada é gravado.
    await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_B],
      add: tags.slice(0, 8).map((tag) => tag.id),
    });
    expect(await ctx.store.getChatTags(user.id, CHAT_B)).toHaveLength(8);
    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: [CHAT_A, CHAT_B],
        add: [tags[8]!.id],
      }),
      TAG_ERROR_CHAT_LIMIT,
    );
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((tag) => tag.name)).toEqual(["T0", "T1"]);

    // Limite 8 também para adicionar a nona numa conversa cheia.
    await expectTagError(
      ctx.store.assignChatTags(user.id, { chatJids: [CHAT_B], add: [tags[8]!.id] }),
      TAG_ERROR_CHAT_LIMIT,
    );

    // Remover antes de adicionar permite trocar uma tag mantendo 8.
    const swap = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_B],
      remove: [tags[1]!.id],
      add: [tags[8]!.id],
    });
    expect(swap.updated).toBe(1);
    expect(swap.addedLinks).toBe(1);
    expect(swap.removedLinks).toBe(1);
    const bTags = await ctx.store.getChatTags(user.id, CHAT_B);
    expect(bTags).toHaveLength(8);
    expect(bTags.map((tag) => tag.name)).not.toContain("T1");
    expect(bTags.map((tag) => tag.name)).toContain("T8");

    // Remover vínculo ausente é sucesso sem efeito.
    const absent = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      remove: [tags[5]!.id],
    });
    expect(absent.updated).toBe(0);
    expect(absent.unchanged).toBe(1);
  });

  it("bloqueio mantém tags; painel marca bloqueada e MCP não marca", async () => {
    const user = await seedConnected("bloqueio@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, CHAT_B);
    const tag = (await ctx.store.createTag(user.id, { name: "Família" })).tag;

    await ctx.store.setChatPermission(user.id, CHAT_A, "blocked");
    // Painel (usuário) pode marcar conversa bloqueada.
    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [tag.id] });
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((value) => value.id)).toEqual([tag.id]);
    expect((await ctx.store.listTags(user.id)).map((value) => value.id)).toEqual([tag.id]);

    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: [CHAT_A],
        add: [tag.id],
        origin: "assistant",
        clientName: "Agente",
      }),
      TAG_ERROR_CHAT_INVALID,
    );
    // Conversa liberada continua elegível para o assistente.
    await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_B],
      add: [tag.id],
      origin: "assistant",
      clientName: "Agente",
    });
    expect((await ctx.store.getChatTags(user.id, CHAT_B)).map((value) => value.id)).toEqual([tag.id]);

    // Desbloquear mantém as tags (bloqueio só altera chats.permission).
    await ctx.store.setChatPermission(user.id, CHAT_A, "read");
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((value) => value.id)).toEqual([tag.id]);
  });

  it("protege tags do filtro do webhook contra escrita do assistente, salvo opção do webhook", async () => {
    const user = await seedConnected("protecao@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, CHAT_B);
    const filtered = (await ctx.store.createTag(user.id, { name: "Família" })).tag;
    const other = (await ctx.store.createTag(user.id, { name: "Trabalho" })).tag;
    await ctx.db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ($1, 'https://hooks.example.test/x', 'segredo')",
      [user.id],
    );
    await ctx.db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2)", [user.id, filtered.id]);

    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: [CHAT_A],
        add: [filtered.id],
        origin: "assistant",
        clientName: "Agente",
      }),
      TAG_ERROR_WEBHOOK_FILTER_LINK,
    );

    // Tags fora do filtro o assistente pode mexer.
    await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      add: [other.id],
      origin: "assistant",
      clientName: "Agente",
    });
    // Usuário adiciona a tag filtrada; assistente repetir add é no-op permitido.
    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [filtered.id] });
    const noopAdd = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      add: [filtered.id],
      origin: "assistant",
      clientName: "Agente",
    });
    expect(noopAdd.updated).toBe(0);

    // Remover efetivamente é recusado até liberar a opção.
    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: [CHAT_A],
        remove: [filtered.id],
        origin: "assistant",
        clientName: "Agente",
      }),
      TAG_ERROR_WEBHOOK_FILTER_LINK,
    );
    await ctx.db.query("UPDATE outbound_webhooks SET allow_assistant_tag_changes = TRUE WHERE user_id = $1", [user.id]);
    const allowed = await ctx.store.assignChatTags(user.id, {
      chatJids: [CHAT_A],
      remove: [filtered.id],
      origin: "assistant",
      clientName: "Agente",
    });
    expect(allowed.updated).toBe(1);
    expect((await ctx.store.getChatTags(user.id, CHAT_A)).map((value) => value.id)).toEqual([other.id]);

    // Mesmo com a opção, excluir tag filtrada continua recusado.
    await expectTagError(
      ctx.store.deleteTag(user.id, { tagId: filtered.id, origin: "assistant", clientName: "Agente" }),
      TAG_ERROR_WEBHOOK_FILTER_DELETE,
    );

    // Limites de lote por origem.
    const many = Array.from({ length: 51 }, (_, index) => `chat-${index}@s.whatsapp.net`);
    await expectTagError(
      ctx.store.assignChatTags(user.id, { chatJids: many, add: [other.id] }),
      TAG_ERROR_TOO_MANY_PANEL,
    );
    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: many.slice(0, 21),
        add: [other.id],
        origin: "assistant",
        clientName: "Agente",
      }),
      TAG_ERROR_TOO_MANY_MCP,
    );
  });

  it("conta precisa estar conectada para escrever tags", async () => {
    const user = await ctx.store.ensureUser("sem-conta@example.com");
    await expectTagError(ctx.store.createTag(user.id, { name: "Sem conta" }), TAG_ERROR_DISCONNECTED);
    await expectTagError(ctx.store.setAssistantTagsEnabled(user.id, false), TAG_ERROR_DISCONNECTED);
  });

  it("limita listas add/remove do assistente e deduplica aliases da mesma conversa no lote", async () => {
    const user = await seedConnected("lote-regras@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, LID_A);
    await seedChat(user.id, PHONE_A);
    const tag = (await ctx.store.createTag(user.id, { name: "Família" })).tag;

    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: [CHAT_A],
        add: Array.from({ length: TAG_FILTER_MAX + 1 }, (_, index) => `T${index}`),
        origin: "assistant",
        clientName: "Agente",
      }),
      TAG_ERROR_INVALID_DATA,
      "invalid_data",
    );
    await expectTagError(
      ctx.store.assignChatTags(user.id, {
        chatJids: [CHAT_A],
        remove: Array.from({ length: TAG_MAX_PER_USER + 1 }, (_, index) => `T${index}`),
        origin: "assistant",
        clientName: "Agente",
      }),
      TAG_ERROR_INVALID_DATA,
      "invalid_data",
    );

    const hashLid = ctx.store.jidHash(LID_A);
    const hashPhone = ctx.store.jidHash(PHONE_A);
    await ctx.db.query(
      `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash) VALUES
       ($1, $2, $3), ($1, $3, $2)
       ON CONFLICT DO NOTHING`,
      [user.id, hashLid, hashPhone],
    );
    const added = await ctx.store.assignChatTags(user.id, {
      chatJids: [LID_A, PHONE_A],
      add: [tag.id],
    });
    expect(added).toMatchObject({ updated: 1, unchanged: 0, addedLinks: 1 });
    const noop = await ctx.store.assignChatTags(user.id, {
      chatJids: [LID_A, PHONE_A],
      add: [tag.id],
    });
    expect(noop).toMatchObject({ updated: 0, unchanged: 1, addedLinks: 0 });
    const removed = await ctx.store.assignChatTags(user.id, {
      chatJids: [PHONE_A, LID_A],
      remove: [tag.id],
    });
    expect(removed).toMatchObject({ updated: 1, unchanged: 0, removedLinks: 1 });
    expect(await ctx.store.getChatTags(user.id, PHONE_A)).toEqual([]);
    expect(await ctx.store.getChatTags(user.id, LID_A)).toEqual([]);
  });
});

describe("Store: leitura em lote, filtros e aliases LID/telefone persistentes", () => {
  it("lê tags em lote e filtra conversas por any/all", async () => {
    const user = await seedConnected("lote@example.com");
    await seedChat(user.id, CHAT_A);
    await seedChat(user.id, CHAT_B);
    const t1 = (await ctx.store.createTag(user.id, { name: "Família" })).tag;
    const t2 = (await ctx.store.createTag(user.id, { name: "Trabalho" })).tag;
    const t3 = (await ctx.store.createTag(user.id, { name: "Amigos" })).tag;
    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [t1.id, t2.id] });
    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_B], add: [t1.id] });

    const hashA = ctx.store.jidHash(CHAT_A);
    const hashB = ctx.store.jidHash(CHAT_B);
    const map = await ctx.store.getChatTagsByHashes(user.id, [hashA, hashB]);
    expect(map.get(hashA)?.map((tag) => tag.name)).toEqual(["Família", "Trabalho"]);
    expect(map.get(hashB)?.map((tag) => tag.name)).toEqual(["Família"]);

    expect(
      (await ctx.store.filterChatHashesByTags(user.id, [hashA, hashB], ["família"], "any")).sort(),
    ).toEqual([hashA, hashB].sort());
    expect(
      await ctx.store.filterChatHashesByTags(user.id, [hashA, hashB], ["família", "trabalho"], "all"),
    ).toEqual([hashA]);
    expect(
      await ctx.store.filterChatHashesByTags(user.id, [hashA, hashB], [t1.id, t3.id], "any"),
    ).toEqual([hashA, hashB]);
    expect(
      await ctx.store.filterChatHashesByTags(user.id, [hashA, hashB], ["desconhecida"], "any"),
    ).toEqual([]);
  });

  it("persiste par LID/telefone ao final da ingestão, sobrevive a clearMessageCache + novo Store e remove de todos os aliases", async () => {
    const user = await seedConnected("lid@example.com");
    await seedChat(user.id, LID_A);
    await seedChat(user.id, PHONE_A);
    const tag = (await ctx.store.createTag(user.id, { name: "Família" })).tag;
    // Marca o telefone antes de o par ser conhecido em memória.
    await ctx.store.assignChatTags(user.id, { chatJids: [PHONE_A], add: [tag.id] });

    // Ingestão aprende o par LID <-> telefone; flush no final persiste o alias porque o telefone tem tags.
    await ctx.store.ingestParsed(user.id, {
      waId: "m-lid-1",
      chatJid: PHONE_A,
      altChatJid: LID_A,
      senderJid: PHONE_A,
      senderName: null,
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi",
      sentAt: new Date(),
      media: null,
    });
    const aliases = await ctx.db.query<{ jid_hash: string; alias_jid_hash: string }>(
      "SELECT jid_hash, alias_jid_hash FROM chat_tag_aliases WHERE user_id = $1",
      [user.id],
    );
    const hashLid = ctx.store.jidHash(LID_A);
    const hashPhone = ctx.store.jidHash(PHONE_A);
    expect(aliases.rows).toHaveLength(2);
    expect(aliases.rows).toEqual(
      expect.arrayContaining([
        { jid_hash: hashLid, alias_jid_hash: hashPhone },
        { jid_hash: hashPhone, alias_jid_hash: hashLid },
      ]),
    );
    expect(JSON.stringify(aliases.rows)).not.toContain("5511911111111");

    await ctx.store.clearMessageCache(user.id);
    const config = ctx.store.config;
    const restarted = new Store(ctx.db, config, ctx.wuz, createTranscriber(config), new MemoryMessageCache());
    expect((await restarted.getChatTags(user.id, PHONE_A)).map((value) => value.id)).toEqual([tag.id]);
    expect((await restarted.getChatTags(user.id, LID_A)).map((value) => value.id)).toEqual([tag.id]);

    // Remover usando o @lid apaga o vínculo de todos os aliases.
    await restarted.assignChatTags(user.id, { chatJids: [LID_A], remove: [tag.id] });
    expect(await restarted.getChatTags(user.id, PHONE_A)).toEqual([]);
    expect(await restarted.getChatTags(user.id, LID_A)).toEqual([]);
    const links = await ctx.db.query("SELECT 1 FROM chat_tags WHERE user_id = $1", [user.id]);
    expect(links.rows).toHaveLength(0);
  });

  it("não persiste par LID/telefone sem tags nem alias relevante", async () => {
    const user = await seedConnected("sem-alias@example.com");
    await seedChat(user.id, LID_B);
    await seedChat(user.id, PHONE_B);
    await ctx.store.ingestParsed(user.id, {
      waId: "m-lid-2",
      chatJid: PHONE_B,
      altChatJid: LID_B,
      senderJid: PHONE_B,
      senderName: null,
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi",
      sentAt: new Date(),
      media: null,
    });
    const aliases = await ctx.db.query("SELECT 1 FROM chat_tag_aliases WHERE user_id = $1", [user.id]);
    expect(aliases.rows).toHaveLength(0);
  });

  it("mantém fila em falha de flush e propaga erro nas leituras de tags", async () => {
    const user = await seedConnected("falha@example.com");
    await seedChat(user.id, LID_A);
    await seedChat(user.id, PHONE_A);
    const tag = (await ctx.store.createTag(user.id, { name: "Família" })).tag;
    await ctx.store.assignChatTags(user.id, { chatJids: [PHONE_A], add: [tag.id] });
    await ctx.store.ingestParsed(user.id, {
      waId: "m-falha",
      chatJid: PHONE_A,
      altChatJid: LID_A,
      senderJid: PHONE_A,
      senderName: null,
      fromMe: false,
      isGroup: false,
      kind: "text",
      text: "oi",
      sentAt: new Date(),
      media: null,
    });
    // Limpa aliases persistidos e força um novo par pendente sem gravar.
    await ctx.db.query("DELETE FROM chat_tag_aliases WHERE user_id = $1", [user.id]);
    const storeInternals = ctx.store as unknown as {
      enqueueTagAliasPair(userId: string, lidJid: string, phoneJid: string): void;
      pendingTagAliases: Map<string, Map<string, unknown>>;
    };
    storeInternals.enqueueTagAliasPair(user.id, LID_A, PHONE_A);
    const originalTransaction = ctx.store.db.transaction.bind(ctx.store.db);
    let failOnce = true;
    ctx.store.db.transaction = async (fn) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("banco indisponível");
      }
      return originalTransaction(fn);
    };
    await expectTagError(ctx.store.listTags(user.id), "Não foi possível atualizar as tags agora. Tente novamente em instantes.");
    expect(storeInternals.pendingTagAliases.get(user.id)?.size).toBe(1);
    // Próxima leitura tenta de novo e persiste o par.
    expect((await ctx.store.listTags(user.id)).length).toBe(1);
    expect(storeInternals.pendingTagAliases.get(user.id)?.size ?? 0).toBe(0);
    const aliases = await ctx.db.query("SELECT 1 FROM chat_tag_aliases WHERE user_id = $1", [user.id]);
    expect(aliases.rows).toHaveLength(2);
  });
});

describe("Store: fusão LID/telefone e wipe", () => {
  it("funde @lid no telefone preservando união acima de 8 e atualizando aliases", async () => {
    const user = await seedConnected("merge@example.com");
    await seedChat(user.id, LID_A);
    await seedChat(user.id, PHONE_A);
    const tags = [];
    for (let i = 0; i < 10; i += 1) {
      tags.push((await ctx.store.createTag(user.id, { name: `M${i}` })).tag);
    }
    await ctx.store.assignChatTags(user.id, { chatJids: [PHONE_A], add: [tags[0]!.id, tags[1]!.id] });
    await ctx.store.assignChatTags(user.id, { chatJids: [LID_A], add: tags.slice(1, 9).map((tag) => tag.id) });
    expect(await ctx.store.getChatTags(user.id, LID_A)).toHaveLength(8);

    const hashLid = ctx.store.jidHash(LID_A);
    const hashPhone = ctx.store.jidHash(PHONE_A);
    const neighbor = ctx.store.jidHash("999999999999999@lid");
    await ctx.db.query(
      `INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash) VALUES
       ($1, $2, $3), ($1, $3, $2), ($1, $2, $4), ($1, $4, $2)
       ON CONFLICT DO NOTHING`,
      [user.id, hashLid, hashPhone, neighbor],
    );

    const lidChat = (await ctx.store.getChat(user.id, LID_A)) as ChatRow;
    const merge = (
      ctx.store as unknown as {
        mergeLidChatIntoPhone(userId: string, lidChat: ChatRow, phone: string, name: string): Promise<void>;
      }
    ).mergeLidChatIntoPhone.bind(ctx.store);
    await merge(user.id, lidChat, PHONE_A.split("@")[0]!, "Eu");

    expect(await ctx.store.getChat(user.id, LID_A)).toBeNull();
    const phoneTags = await ctx.store.getChatTags(user.id, PHONE_A);
    expect(phoneTags).toHaveLength(9);
    expect(phoneTags.map((tag) => tag.name)).toEqual(["M0", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8"]);
    const aliases = await ctx.db.query<{ jid_hash: string; alias_jid_hash: string }>(
      "SELECT jid_hash, alias_jid_hash FROM chat_tag_aliases WHERE user_id = $1",
      [user.id],
    );
    expect(aliases.rows).toEqual(
      expect.arrayContaining([
        { jid_hash: hashPhone, alias_jid_hash: neighbor },
        { jid_hash: neighbor, alias_jid_hash: hashPhone },
      ]),
    );
    expect(aliases.rows.some((row) => row.jid_hash === hashLid || row.alias_jid_hash === hashLid)).toBe(false);

    // Passou de 8: não permite aumentar, mas permite remover.
    await expectTagError(
      ctx.store.assignChatTags(user.id, { chatJids: [PHONE_A], add: [tags[9]!.id] }),
      TAG_ERROR_CHAT_LIMIT,
    );
    const removed = await ctx.store.assignChatTags(user.id, { chatJids: [PHONE_A], remove: [tags[2]!.id] });
    expect(removed.updated).toBe(1);
    expect(await ctx.store.getChatTags(user.id, PHONE_A)).toHaveLength(8);
  });

  it("wipe apaga tags, vínculos, aliases, filtro de webhook e restaura a opção do assistente", async () => {
    const user = await seedConnected("wipe-tags@example.com");
    await seedChat(user.id, CHAT_A);
    const tag = (await ctx.store.createTag(user.id, { name: "Família" })).tag;
    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [tag.id], origin: "assistant", clientName: "Agente" });
    await ctx.db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ($1, 'https://hooks.example.test/x', 'segredo')",
      [user.id],
    );
    await ctx.db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2)", [user.id, tag.id]);
    await ctx.db.query(
      "INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash) VALUES ($1, 'h-a', 'h-b')",
      [user.id],
    );
    await ctx.store.setAssistantTagsEnabled(user.id, false);

    await disconnectAndWipe(ctx.store, user.id);

    for (const table of [
      "outbound_webhook_tags",
      "chat_tags",
      "tags",
      "chat_tag_aliases",
      "assistant_tag_activity",
      "outbound_webhooks",
      "chats",
      "wa_accounts",
    ]) {
      const result = await ctx.db.query<{ n: string | number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = $1`, [user.id]);
      expect(Number(result.rows[0]?.n ?? -1)).toBe(0);
    }
    const pref = await ctx.db.query<{ assistant_tags_enabled: boolean }>(
      "SELECT assistant_tags_enabled FROM users WHERE id = $1",
      [user.id],
    );
    expect(pref.rows[0]?.assistant_tags_enabled).toBe(true);
    expect(await ctx.store.getAccount(user.id)).toBeNull();

    // Não permite recriar tags depois do wipe.
    await expectTagError(ctx.store.createTag(user.id, { name: "Depois" }), TAG_ERROR_DISCONNECTED);
    const leftover = await ctx.db.query("SELECT 1 FROM tags WHERE user_id = $1", [user.id]);
    expect(leftover.rows).toHaveLength(0);
  });

  it("concorrência entre wipe e escritas de tags não deixa resíduos", async () => {
    const user = await seedConnected("wipe-concorrencia@example.com");
    await seedChat(user.id, CHAT_A);
    const tag = (await ctx.store.createTag(user.id, { name: "Família" })).tag;
    await ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [tag.id], origin: "assistant", clientName: "Agente" });
    await ctx.db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ($1, 'https://hooks.example.test/x', 'segredo')",
      [user.id],
    );
    await ctx.db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2)", [user.id, tag.id]);
    await ctx.db.query(
      "INSERT INTO chat_tag_aliases (user_id, jid_hash, alias_jid_hash) VALUES ($1, 'h-a', 'h-b')",
      [user.id],
    );
    await ctx.store.setAssistantTagsEnabled(user.id, false);

    const results = await Promise.allSettled([
      disconnectAndWipe(ctx.store, user.id),
      ctx.store.createTag(user.id, { name: "Concorrente" }),
      ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], add: [tag.id] }),
      ctx.store.assignChatTags(user.id, { chatJids: [CHAT_A], remove: [tag.id] }),
    ]);
    expect(results[0]?.status).toBe("fulfilled");

    for (const table of [
      "outbound_webhook_tags",
      "chat_tags",
      "tags",
      "chat_tag_aliases",
      "assistant_tag_activity",
      "wa_accounts",
    ]) {
      const result = await ctx.db.query<{ n: string | number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = $1`, [user.id]);
      expect(Number(result.rows[0]?.n ?? -1)).toBe(0);
    }
    const pref = await ctx.db.query<{ assistant_tags_enabled: boolean }>(
      "SELECT assistant_tags_enabled FROM users WHERE id = $1",
      [user.id],
    );
    expect(pref.rows[0]?.assistant_tags_enabled).toBe(true);
  });
});
