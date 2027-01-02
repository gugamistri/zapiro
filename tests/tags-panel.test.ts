import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth, testAuthCookie } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { encryptText, sha256Hex } from "../src/crypto.js";
import { migrate, type Db } from "../src/db.js";
import { Store } from "../src/store.js";
import { TAG_PALETTE, TAG_PALETTE_KEYS } from "../src/tags.js";
import { createTranscriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

function testConfig(): AppConfig {
  return {
    nodeEnv: "test",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:3000",
    legacyPublicBaseUrls: [],
    databaseUrl: "pglite://memory",
    redisUrl: null,
    messageEncryptionKey: Buffer.alloc(32, 9),
    clerkPublishableKey: null,
    clerkSecretKey: null,
    wuzapiBaseUrl: "http://wuzapi.test",
    wuzapiAdminToken: "admin",
    wuzapiHmacKey: null,
    webhookPublicUrl: "http://app.test/webhooks/wuzapi",
    transcribeProvider: "none",
    deepgramApiKey: null,
    openaiApiKey: null,
    openaiTranscribeModel: "whisper-1",
    transcribeUrl: null,
    transcribeModel: "Systran/faster-whisper-small",
    transcribeLanguage: "pt",
    retentionDefaultHours: 24,
    messageCachePerChatCap: 200,
    maxRecipientsPerContent: 5,
    sendWindowHours: 24,
    controllerName: "Zapiro (self-hosted)",
    privacyContactEmail: "privacy@example.com",
  };
}

const cfg = testConfig();
const PHONE = "5511988887777";

describe("Painel de tags: CRUD, cores, origem e opção do assistente", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let store: Store;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
    wuz = new FakeWuzapi();
    store = new Store(db, cfg, wuz, createTranscriber(cfg));
    const app = createApp({ store, config: cfg, auth: createTestAuth() });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("endereço inválido");
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  async function seedConnected(email: string, phone = PHONE) {
    const user = await store.ensureUser(email);
    await db.query(
      "INSERT INTO wa_accounts (user_id, phone_hash, phone_enc, wuzapi_user_id, wuzapi_token_enc, webhook_secret_hash, status) VALUES ($1,$2,$3,$4,$5,$6,'connected')",
      [
        user.id,
        store.phoneHash(phone),
        encryptText(cfg.messageEncryptionKey, phone),
        "w1",
        encryptText(cfg.messageEncryptionKey, "tok-1"),
        sha256Hex("sec-" + phone),
      ],
    );
    return user;
  }

  function login(email: string): string {
    return testAuthCookie(email);
  }

  function postForm(
    path: string,
    cookie: string | null,
    fields: Record<string, string | string[]>,
    options: { origin?: string; fetchBase?: string } = {},
  ) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) for (const item of value) params.append(key, item);
      else params.append(key, value);
    }
    const targetBase = options.fetchBase ?? base;
    const headers: Record<string, string> = {
      origin: options.origin ?? new URL(targetBase).origin,
      "content-type": "application/x-www-form-urlencoded",
    };
    if (cookie) headers.cookie = cookie;
    return fetch(`${targetBase}${path}`, {
      method: "POST",
      headers,
      body: params.toString(),
      redirect: "manual",
    });
  }

  async function getHtml(path: string, cookie: string): Promise<string> {
    const res = await fetch(`${base}${path}`, { headers: { cookie } });
    expect(res.status, path).toBe(200);
    return res.text();
  }

  function sectionOf(html: string): string {
    const start = html.indexOf('id="chat-tags"');
    expect(start, "seção #chat-tags ausente").toBeGreaterThan(-1);
    const end = html.indexOf("</section>", start);
    expect(end).toBeGreaterThan(start);
    return html.slice(html.lastIndexOf("<section", start), end);
  }

  it("cria, edita e exclui tags com PRG, paleta, hex, contagens e feedback inline", async () => {
    const user = await seedConnected("crud@example.com");
    const cookie = login("crud@example.com");
    const chatJid = "5511911112222@s.whatsapp.net";
    await store.upsertChat(user.id, { jid: chatJid, name: "Ana", isGroup: false });

    const before = await getHtml("/?tab=conversas", cookie);
    const section = sectionOf(before);
    expect(section).toContain("Gerenciar tags");
    expect(section).toContain("Você ainda não tem tags. Crie uma para organizar suas conversas.");
    expect(section).toContain("Use tags para organizar contatos e grupos. Elas servem para filtrar conversas, buscar mensagens e escolher quais avisos enviar pelo webhook. Tags não mudam as permissões de acesso.");
    expect(section).toContain('id="chat-tags-info-tooltip"');
    expect(section).toContain('aria-label="Nova tag"');
    expect(section).toContain('maxlength="32"');
    expect(section).toContain('type="color"');
    expect(section).toContain("#RRGGBB");
    expect(section).toContain('action="/settings/tags"');
    expect(section).toContain('action="/settings/tags/update"');
    expect(section).toContain('action="/settings/tags/assistant"');
    expect(section).toContain("Salvar tag");
    expect(section).toContain("Cancelar");
    expect(section).toContain("Permitir que assistentes gerenciem tags");
    expect(section).not.toMatch(/\bRAM\b/);
    expect(before).not.toMatch(/\bRAM\b/);
    for (const key of TAG_PALETTE_KEYS) {
      expect(section).toContain(`value="${key}"`);
      expect(section).toContain(TAG_PALETTE[key].label);
    }

    // Criar com cor da paleta.
    const created = await postForm("/settings/tags", cookie, {
      name: "Família",
      color: "rose",
      tab: "conversas",
    });
    expect(created.status).toBe(302);
    expect(created.headers.get("location")).toBe("/?tab=conversas&notice=tag_created#chat-tags");
    const tagsAfterCreate = await store.listTags(user.id);
    expect(tagsAfterCreate).toHaveLength(1);
    expect(tagsAfterCreate[0]).toMatchObject({
      name: "Família",
      color_key: "rose",
      color_hex: null,
      created_by: "user",
      updated_by: "user",
    });

    const afterCreate = await getHtml("/?tab=conversas&notice=tag_created", cookie);
    const createdSection = sectionOf(afterCreate);
    expect(createdSection).toContain("Tag criada.");
    expect(createdSection).toMatch(/role="status"[^>]*>[\s\S]*?Tag criada\./);
    expect(createdSection).toContain("tag-chip-rose");
    expect(createdSection).toContain("Família");
    expect(createdSection).toContain("0 conversas");
    expect(createdSection).toContain('aria-label="Editar tag"');
    expect(createdSection).toContain('aria-label="Excluir tag"');
    expect(createdSection).toContain('data-confirm-title="Excluir esta tag?"');
    expect(createdSection).toContain("As conversas e mensagens não serão apagadas.");
    expect(afterCreate).not.toContain("notice-banner");

    // Criar com hex personalizado.
    const createdHex = await postForm("/settings/tags", cookie, {
      name: "Trabalho",
      color: "#0ea5e9",
      tab: "grupos",
    });
    expect(createdHex.status).toBe(302);
    expect(createdHex.headers.get("location")).toBe("/?tab=grupos&notice=tag_created#chat-tags");
    const hexTag = (await store.listTags(user.id)).find((tag) => tag.name === "Trabalho");
    expect(hexTag).toMatchObject({ color_key: "custom", color_hex: "#0EA5E9" });

    // As mesmas tags aparecem nas duas abas; cor personalizada é aplicada no servidor validada.
    const groupsHtml = await getHtml("/?tab=grupos", cookie);
    const groupsSection = sectionOf(groupsHtml);
    expect(groupsSection).toContain("Família");
    expect(groupsSection).toContain("Trabalho");
    expect(groupsSection).toContain("background:#0EA5E9");
    expect(groupsHtml).toContain('<a href="/?tab=grupos" class="is-active" aria-current="page">');

    // Vincular uma conversa para conferir a contagem e o corpo de confirmação.
    await store.assignChatTags(user.id, { chatJids: [chatJid], add: [tagsAfterCreate[0]!.id] });
    const withCount = await getHtml("/?tab=conversas", cookie);
    const countSection = sectionOf(withCount);
    expect(countSection).toContain("1 conversa");
    expect(countSection).toContain("A tag e seus vínculos com 1 conversa(s) serão removidos.");

    // Renomear e trocar a cor pela paleta.
    const updated = await postForm("/settings/tags/update", cookie, {
      tag_id: tagsAfterCreate[0]!.id,
      name: "Família Silva",
      color: "violet",
      tab: "conversas",
    });
    expect(updated.status).toBe(302);
    expect(updated.headers.get("location")).toBe("/?tab=conversas&notice=tag_updated#chat-tags");
    const updatedTag = (await store.listTags(user.id)).find((tag) => tag.id === tagsAfterCreate[0]!.id);
    expect(updatedTag).toMatchObject({ name: "Família Silva", color_key: "violet", color_hex: null });
    const updatedHtml = await getHtml("/?tab=conversas&notice=tag_updated", cookie);
    const updatedSection = sectionOf(updatedHtml);
    expect(updatedSection).toContain("Tag atualizada.");
    expect(updatedSection).toContain("tag-chip-violet");
    expect(updatedSection).toContain("Família Silva");
    expect(updatedHtml).not.toContain("notice-banner");

    // Trocar para hex personalizado no update.
    const updatedHex = await postForm("/settings/tags/update", cookie, {
      tag_id: tagsAfterCreate[0]!.id,
      name: "Família Silva",
      color: "#112233",
      tab: "conversas",
    });
    expect(updatedHex.status).toBe(302);
    expect(
      (await store.listTags(user.id)).find((tag) => tag.id === tagsAfterCreate[0]!.id),
    ).toMatchObject({ color_key: "custom", color_hex: "#112233" });

    // Excluir remove a tag e seus vínculos.
    const deleted = await postForm("/settings/tags/delete", cookie, {
      tag_id: tagsAfterCreate[0]!.id,
      tab: "conversas",
    });
    expect(deleted.status).toBe(302);
    expect(deleted.headers.get("location")).toBe("/?tab=conversas&notice=tag_deleted#chat-tags");
    expect((await store.listTags(user.id)).map((tag) => tag.name)).toEqual(["Trabalho"]);
    const afterDelete = await getHtml("/?tab=conversas&notice=tag_deleted", cookie);
    const deletedSection = sectionOf(afterDelete);
    expect(deletedSection).toContain("Tag excluída.");
    expect(deletedSection).not.toContain("Família Silva");
    expect(afterDelete).not.toContain("notice-banner");
  });

  it("valida nome, cor, duplicada, campos repetidos e tag inexistente, preservando o rascunho", async () => {
    const user = await seedConnected("validacao@example.com");
    const cookie = login("validacao@example.com");

    async function expectError(
      path: string,
      fields: Record<string, string | string[]>,
      message: string,
      status = 400,
    ): Promise<string> {
      const res = await postForm(path, cookie, fields);
      expect(res.status, `${path} ${message}`).toBe(status);
      const html = await res.text();
      expect(html).toContain("Gerenciar tags");
      const section = sectionOf(html);
      expect(section).toContain(message);
      expect(section).toMatch(new RegExp(`role="alert"[^>]*>[\\s\\S]*?${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      expect(html).not.toContain("notice-banner");
      return section;
    }

    await expectError("/settings/tags", { color: "blue", tab: "conversas" }, "Informe o nome da tag.");
    await expectError("/settings/tags", { name: "   ", color: "blue", tab: "conversas" }, "Informe o nome da tag.");
    await expectError("/settings/tags", { name: ["Família", "Trabalho"], color: "blue", tab: "conversas" }, "O nome da tag é inválido.");
    await expectError("/settings/tags", { name: "A".repeat(33), color: "blue", tab: "conversas" }, "O nome da tag pode ter no máximo 32 caracteres.");
    await expectError("/settings/tags", { name: "!!!", color: "blue", tab: "conversas" }, "O nome da tag é inválido.");
    await expectError("/settings/tags", { name: "5511999999999", color: "blue", tab: "conversas" }, "O nome da tag é inválido.");
    await expectError(
      "/settings/tags",
      { name: "Nova", color: "azul", tab: "conversas" },
      "Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.",
    );
    const draftSection = await expectError(
      "/settings/tags",
      { name: "Nova", color: ["blue", "rose"], tab: "grupos" },
      "Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.",
    );
    expect(draftSection).toContain('value="Nova"');
    expect(await store.listTags(user.id)).toHaveLength(0);

    const created = await postForm("/settings/tags", cookie, { name: "Família", color: "blue", tab: "conversas" });
    expect(created.status).toBe(302);
    const tag = (await store.listTags(user.id))[0]!;
    await expectError("/settings/tags", { name: "FAMÍLIA", color: "rose", tab: "conversas" }, "Já existe uma tag com esse nome.");

    await expectError(
      "/settings/tags/update",
      { tag_id: tag.id, name: "Outra", color: "nope", tab: "conversas" },
      "Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.",
    );
    const updateDraft = await expectError(
      "/settings/tags/update",
      { tag_id: tag.id, name: "Outra", color: ["rose", "blue"], tab: "conversas" },
      "Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.",
    );
    expect(updateDraft).toContain('action="/settings/tags/update"');
    expect(updateDraft).toContain('value="Outra"');
    expect(updateDraft).toContain("tag-form-sheet is-open");
    expect(updateDraft.indexOf('data-tag-form="edit"')).toBeLessThan(updateDraft.indexOf('class="tag-list"'));
    expect((await store.listTags(user.id))[0]).toMatchObject({ name: "Família", color_key: "blue" });

    await expectError(
      "/settings/tags/update",
      { tag_id: [tag.id, "outra"], name: "Outra", color: "rose", tab: "conversas" },
      "Dados de tags inválidos.",
    );
    await expectError(
      "/settings/tags/update",
      { tag_id: "nao-existe", name: "Outra", color: "rose", tab: "conversas" },
      "Tag não encontrada.",
    );
    await expectError(
      "/settings/tags/delete",
      { tag_id: ["a", "b"], tab: "conversas" },
      "Dados de tags inválidos.",
    );
    await expectError(
      "/settings/tags/delete",
      { tag_id: "nao-existe", tab: "conversas" },
      "Tag não encontrada.",
    );
    expect(await store.listTags(user.id)).toHaveLength(1);
  });

  it("mantém nome e cor atômicos quando a atualização falha", async () => {
    const user = await seedConnected("atomo@example.com");
    const cookie = login("atomo@example.com");
    const tag = (await store.createTag(user.id, { name: "Família", color: "blue" })).tag;
    const expectUnchanged = async () => {
      const current = (await store.listTags(user.id)).find((item) => item.id === tag.id);
      expect(current).toMatchObject({ name: "Família", color_key: "blue", color_hex: null });
    };

    const invalid = await postForm("/settings/tags/update", cookie, {
      tag_id: tag.id,
      name: "Outra",
      color: "nope",
      tab: "conversas",
    });
    expect(invalid.status).toBe(400);
    expect(sectionOf(await invalid.text())).toContain("Cor inválida. Use uma cor da paleta ou um hex #RRGGBB.");
    await expectUnchanged();

    const spy = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("falha simulada"));
    const failed = await postForm("/settings/tags/update", cookie, {
      tag_id: tag.id,
      name: "Outra",
      color: "rose",
      tab: "conversas",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(failed.status).toBe(500);
    expect(sectionOf(await failed.text())).toContain(
      "Não foi possível atualizar as tags agora. Tente novamente em instantes.",
    );
    await expectUnchanged();
  });

  it("mostra erro inline e desabilita a opção quando as tags não carregam", async () => {
    await seedConnected("falha-tags@example.com");
    const cookie = login("falha-tags@example.com");
    const spy = vi.spyOn(store, "listTags").mockRejectedValueOnce(new Error("falha simulada"));
    const html = await getHtml("/?tab=conversas", cookie);
    expect(spy).toHaveBeenCalled();
    const section = sectionOf(html);
    expect(section).toContain("Não foi possível atualizar as tags agora. Tente novamente em instantes.");
    expect(section).toMatch(/role="alert"[\s\S]*?Não foi possível atualizar as tags agora/);
    expect(section).not.toContain("tag-empty-state");
    expect(section).not.toContain("Você ainda não tem tags.");
    expect(section).not.toContain('<option value="enabled" selected>');
    expect(section).toContain('<select id="tag-assistant-enabled" name="assistant_tags_enabled" disabled>');
    expect(section).toContain('<button class="btn btn-secondary btn-sm" type="submit" disabled>Salvar opção</button>');
  });

  it("protege as quatro rotas com CSRF cross-origin", async () => {
    await seedConnected("csrf-tags@example.com");
    const cookie = login("csrf-tags@example.com");
    const routes = [
      "/settings/tags",
      "/settings/tags/update",
      "/settings/tags/delete",
      "/settings/tags/assistant",
    ];
    for (const path of routes) {
      const res = await postForm(
        path,
        cookie,
        { name: "Tag", color: "blue", tag_id: "x", assistant_tags_enabled: "enabled", tab: "conversas" },
        { origin: "https://evil.example" },
      );
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: "origem não permitida" });
    }
    expect(await store.listTags((await store.ensureUser("csrf-tags@example.com")).id)).toHaveLength(0);
  });

  it("redireciona sessão expirada para Contatos ou Grupos sem repetir a ação", async () => {
    const user = await seedConnected("sessao-tags@example.com");
    const cases: Array<{ path: string; fields: Record<string, string | string[]> }> = [
      { path: "/settings/tags", fields: { name: "Tag", color: "blue" } },
      { path: "/settings/tags/update", fields: { tag_id: "x", name: "Tag", color: "blue" } },
      { path: "/settings/tags/delete", fields: { tag_id: "x" } },
      { path: "/settings/tags/assistant", fields: { assistant_tags_enabled: "disabled" } },
    ];
    for (const item of cases) {
      for (const tab of ["conversas", "grupos"]) {
        const res = await postForm(item.path, null, { ...item.fields, tab });
        expect(res.status, `${item.path} ${tab}`).toBe(302);
        const expected = `/?tab=${tab}&notice=tags_session_renewed#chat-tags`;
        expect(res.headers.get("location")).toBe(`/login?next=${encodeURIComponent(expected)}`);
      }
    }
    // Sem tab explícita, o destino fixo é Contatos.
    const noTab = await postForm("/settings/tags", null, { name: "Tag", color: "blue" });
    expect(noTab.headers.get("location")).toBe(
      `/login?next=${encodeURIComponent("/?tab=conversas&notice=tags_session_renewed#chat-tags")}`,
    );
    expect(await store.listTags(user.id)).toHaveLength(0);
    expect(await store.getAssistantTagsEnabled(user.id)).toBe(true);

    const cookie = login("sessao-tags@example.com");
    const renewalText = "A ação não foi realizada porque a sessão precisou ser renovada. Tente novamente.";
    for (const tab of ["conversas", "grupos"]) {
      const html = await getHtml(`/?tab=${tab}&notice=tags_session_renewed`, cookie);
      expect(html).toContain(`<a href="/?tab=${tab}" class="is-active" aria-current="page">`);
      expect(html).not.toContain("notice-banner");
      const section = sectionOf(html);
      expect(section).toMatch(/role="alert"[^>]*>[\s\S]*?A ação não foi realizada porque a sessão precisou ser renovada/);
      expect(section).toContain(renewalText);
    }
  });

  it("recusa excluir tag usada no filtro do webhook e mostra link para a seção", async () => {
    const user = await seedConnected("webhook-tag@example.com");
    const cookie = login("webhook-tag@example.com");
    const tag = (await store.createTag(user.id, { name: "Família" })).tag;
    await db.query(
      "INSERT INTO outbound_webhooks (user_id, url, secret_enc) VALUES ($1, 'https://hooks.example.test/x', 'segredo')",
      [user.id],
    );
    await db.query("INSERT INTO outbound_webhook_tags (user_id, tag_id) VALUES ($1, $2)", [user.id, tag.id]);

    const res = await postForm("/settings/tags/delete", cookie, { tag_id: tag.id, tab: "conversas" });
    expect(res.status).toBe(400);
    const html = await res.text();
    const section = sectionOf(html);
    expect(section).toContain("Esta tag está no filtro do webhook. Remova-a do filtro no painel antes de excluir.");
    expect(section).toMatch(/role="alert"[\s\S]*?Esta tag está no filtro do webhook/);
    expect(section).toContain('href="/?tab=privacidade#outbound-webhook"');
    expect(section).toContain("Abrir filtro do webhook");
    expect(await store.listTags(user.id)).toHaveLength(1);

    // Tag fora do filtro continua podendo ser excluída.
    const other = (await store.createTag(user.id, { name: "Outra" })).tag;
    const ok = await postForm("/settings/tags/delete", cookie, { tag_id: other.id, tab: "grupos" });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/?tab=grupos&notice=tag_deleted#chat-tags");
  });

  it("salva a opção do assistente com valores explícitos enabled/disabled", async () => {
    const user = await seedConnected("assistente-tags@example.com");
    const cookie = login("assistente-tags@example.com");
    expect(await store.getAssistantTagsEnabled(user.id)).toBe(true);

    const disabled = await postForm("/settings/tags/assistant", cookie, {
      assistant_tags_enabled: "disabled",
      tab: "grupos",
    });
    expect(disabled.status).toBe(302);
    expect(disabled.headers.get("location")).toBe("/?tab=grupos&notice=tags_assistant_updated#chat-tags");
    expect(await store.getAssistantTagsEnabled(user.id)).toBe(false);
    const htmlDisabled = await getHtml("/?tab=grupos&notice=tags_assistant_updated", cookie);
    const sectionDisabled = sectionOf(htmlDisabled);
    expect(sectionDisabled).toContain('<option value="disabled" selected>');
    expect(sectionDisabled).toContain("Opção de tags do assistente atualizada.");
    expect(htmlDisabled).not.toContain("notice-banner");

    const invalid = await postForm("/settings/tags/assistant", cookie, {
      assistant_tags_enabled: ["enabled", "disabled"],
      tab: "conversas",
    });
    expect(invalid.status).toBe(400);
    expect(sectionOf(await invalid.text())).toContain("Dados de tags inválidos.");
    expect(await store.getAssistantTagsEnabled(user.id)).toBe(false);

    const enabled = await postForm("/settings/tags/assistant", cookie, {
      assistant_tags_enabled: "enabled",
      tab: "conversas",
    });
    expect(enabled.status).toBe(302);
    expect(enabled.headers.get("location")).toBe("/?tab=conversas&notice=tags_assistant_updated#chat-tags");
    expect(await store.getAssistantTagsEnabled(user.id)).toBe(true);
    expect(sectionOf(await getHtml("/?tab=conversas", cookie))).toContain('<option value="enabled" selected>');
  });

  it("escapa XSS em nome de tag e nome do cliente OAuth e mostra origem e atividade", async () => {
    const user = await seedConnected("xss-tags@example.com");
    const cookie = login("xss-tags@example.com");
    const chatJids = ["5511911110001@s.whatsapp.net", "5511911110002@s.whatsapp.net", "5511911110003@s.whatsapp.net"];
    for (const jid of chatJids) await store.upsertChat(user.id, { jid, name: `Contato ${jid.slice(-6)}`, isGroup: false });

    const assistantTag = (await store.createTag(user.id, {
      name: 'Família "teste" & cia',
      color: "teal",
      origin: "assistant",
      clientName: '<img src=x onerror="alert(1)">',
    })).tag;
    const userTag = (await store.createTag(user.id, { name: "Do usuário", color: "amber" })).tag;
    await store.renameTag(user.id, { tagId: userTag.id, newName: "Do usuário", origin: "assistant", clientName: "Agente" });
    await store.recolorTag(user.id, { tagId: userTag.id, color: "green", origin: "assistant", clientName: "Agente" });

    // Linha maliciosa inserida diretamente no banco (defesa extra de escape no SSR).
    await db.query(
      "INSERT INTO tags (id, user_id, name, name_normalized, color_key, created_by, created_by_client_name, updated_by) VALUES ($1,$2,$3,$4,'slate','assistant',$5,'assistant')",
      ["xss-tag", user.id, '<script>alert("tag")</script>', "script alert tag xss", '<svg onload=alert(2)>'],
    );

    await store.assignChatTags(user.id, {
      chatJids,
      add: [assistantTag.id],
      origin: "assistant",
      clientName: "Agente",
    });
    await store.assignChatTags(user.id, {
      chatJids,
      add: [userTag.id],
      origin: "assistant",
      clientName: "Agente",
    });
    await store.assignChatTags(user.id, {
      chatJids,
      remove: [userTag.id],
      origin: "assistant",
      clientName: "Agente",
    });

    const html = await getHtml("/?tab=conversas", cookie);
    const section = sectionOf(html);
    expect(section).toContain("Criada pelo assistente");
    expect(section).toContain("Última alteração pelo assistente");
    expect(section).toContain("O assistente removeu tags de 3 conversas.");
    expect(section).toContain("3 conversas");
    expect(section).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(section).not.toContain('<img src=x onerror="alert(1)">');
    expect(section).toContain("&lt;script&gt;alert(&quot;tag&quot;)&lt;/script&gt;");
    expect(section).not.toContain('<script>alert("tag")</script>');
    expect(section).toContain("&lt;svg onload=alert(2)&gt;");
    expect(section).not.toContain("<svg onload=alert(2)>");
    expect(section).toContain('Família &quot;teste&quot; &amp; cia');
  });

  it("aplica limite separado de 60 escritas por minuto, com 429, Retry-After e aviso inline", async () => {
    await seedConnected("limite-tags@example.com");
    await seedConnected("outro-limite@example.com", "5511977776666");
    const cookie = login("limite-tags@example.com");
    for (let i = 0; i < 60; i += 1) {
      const res = await postForm("/settings/tags", cookie, { color: "blue", tab: "conversas" });
      expect(res.status, `requisição ${i + 1}`).toBe(400);
    }
    const limited = await postForm("/settings/tags", cookie, { color: "blue", tab: "conversas" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    const html = await limited.text();
    const section = sectionOf(html);
    expect(section).toContain("Limite de alterações de tags atingido. Tente novamente mais tarde.");
    expect(section).toMatch(/role="alert"[\s\S]*?Limite de alterações de tags atingido/);

    // O limite é por usuário: outra conta continua podendo escrever.
    const otherCookie = login("outro-limite@example.com");
    const other = await postForm("/settings/tags", otherCookie, { color: "blue", tab: "conversas" });
    expect(other.status).toBe(400);
  });

  it("mantém o CSS mobile first e o JS de sincronização de cores e prévia", async () => {
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    expect(css).toContain(".tag-form-sheet.is-open");
    expect(css).toContain("position: fixed");
    expect(css).toContain("border-radius: 16px 16px 0 0");
    expect(css).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    expect(css).toMatch(/\.tag-panel \.btn\.outbound-webhook-icon-btn\s*\{[^}]*height:\s*44px/);
    expect(css).toMatch(/\.tag-form-sheet\.is-open\s*\{[^}]*z-index:\s*60;/);
    expect(css).not.toMatch(/\.tag-form-sheet\.is-open\s*\{[^}]*z-index:\s*95;/);
    expect(css).toMatch(/\.tag-panel \.sync-history-info-trigger\s*\{[^}]*width:\s*44px/);
    expect(css).toMatch(/\.tag-panel \.sync-history-info-trigger\s*\{[^}]*height:\s*44px/);

    const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    expect(js).toContain("data-tag-form-panel");
    expect(js).toContain("data-tag-palette");
    expect(js).toContain("data-tag-color-picker");
    expect(js).toContain("data-tag-color-hex");
    expect(js).toContain("data-tag-preview-chip");
    expect(js).toContain("preview.textContent");
    expect(js).toContain("style.backgroundColor");
    expect(js).not.toMatch(/\bRAM\b/);

    const web = readFileSync(new URL("../src/web.ts", import.meta.url), "utf8");
    expect(web).not.toMatch(/\bRAM\b/);
  });
});
