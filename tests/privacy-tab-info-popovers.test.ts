import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { OutboundWebhookPanelData } from "../src/outbound-webhook.js";
import { panelPage } from "../src/web.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_IDS = [
  "sync-history-tooltip",
  "privacy-open-source-tooltip",
  "outbound-webhook-intro-tooltip",
  "outbound-webhook-url-tooltip",
  "outbound-webhook-mentions-tooltip",
  "outbound-webhook-chat-kind-tooltip",
  "outbound-webhook-tags-tooltip",
  "outbound-webhook-signing-tooltip",
  "privacy-media-tooltip",
] as const;

const ACTION_TOOLTIP_IDS = [
  "outbound-webhook-save-tooltip",
  "outbound-webhook-enabled-tooltip",
  "outbound-webhook-reactivate-tooltip",
  "outbound-webhook-test-tooltip",
  "outbound-webhook-rotate-tooltip",
  "outbound-webhook-delete-tooltip",
] as const;

const ACTION_FORMS: Record<(typeof ACTION_TOOLTIP_IDS)[number], { id: string; action: string }> = {
  "outbound-webhook-save-tooltip": { id: "outbound-webhook-save-form", action: "/settings/outbound-webhook" },
  "outbound-webhook-enabled-tooltip": { id: "outbound-webhook-enabled-form", action: "/settings/outbound-webhook/enabled" },
  "outbound-webhook-reactivate-tooltip": { id: "outbound-webhook-reactivate-form", action: "/settings/outbound-webhook/reactivate" },
  "outbound-webhook-test-tooltip": { id: "outbound-webhook-test-form", action: "/settings/outbound-webhook/test" },
  "outbound-webhook-rotate-tooltip": { id: "outbound-webhook-rotate-form", action: "/settings/outbound-webhook/rotate" },
  "outbound-webhook-delete-tooltip": { id: "outbound-webhook-delete-form", action: "/settings/outbound-webhook/delete" },
};

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    ...overrides,
  };
}

function renderPrivacyHtml(
  overrides: Partial<AppConfig> = {},
  outboundWebhook?: OutboundWebhookPanelData,
): string {
  return panelPage({
    config: testConfig(overrides),
    email: "privacidade@example.com",
    phone: "5511999999999",
    mode: "except_blocked",
    retention: 24,
    summary: {
      totalChats: 2,
      blockedChats: 0,
      readOnlyChats: 1,
      replyChats: 1,
      groupChats: 1,
      cachedMessages: 3,
      oldestMessageAt: null,
      nextExpiryAt: null,
      storedMediaFiles: 0,
      activeAgentsCount: 1,
    },
    agents: [],
    activeTab: "privacidade",
    outboundWebhook,
  });
}

function extractPanel(html: string, id: string): string {
  const marker = `id="${id}"`;
  const markerIndex = html.indexOf(marker);
  if (markerIndex === -1) throw new Error(`painel ${id} não encontrado no HTML`);
  const start = html.lastIndexOf("<div", markerIndex);
  const end = html.indexOf("</div>", markerIndex);
  if (start === -1 || end === -1) throw new Error(`painel ${id} malformado no HTML`);
  return html.slice(start, end + "</div>".length);
}

function visibleWithoutPanels(html: string): string {
  return html.replace(/<div[^>]*data-sync-history-tooltip-panel[^>]*>[\s\S]*?<\/div>/g, "");
}

function triggerFor(html: string, id: string): string {
  const match = new RegExp(`<button[^>]*aria-controls="${id}"[^>]*>`).exec(html);
  if (!match) throw new Error(`gatilho de ${id} não encontrado no HTML`);
  return match[0];
}

describe("aba Privacidade com popovers reutilizados", () => {
  it("usa IDs únicos e cada gatilho aponta para o próprio painel oculto com ARIA", () => {
    const html = renderPrivacyHtml();
    for (const id of EXPECTED_IDS) {
      const occurrences = html.match(new RegExp(`id="${id}"`, "g")) ?? [];
      expect(occurrences, `id duplicado: ${id}`).toHaveLength(1);

      const panel = extractPanel(html, id);
      expect(panel).toContain('role="tooltip"');
      expect(panel).toContain("data-sync-history-tooltip-panel");
      expect(panel).toMatch(/\bhidden\b/);
      expect(panel.replace(/<[^>]+>/g, "").trim().length).toBeGreaterThan(0);

      const trigger = triggerFor(html, id);
      expect(trigger).toContain('type="button"');
      expect(trigger).toContain('data-sync-history-tooltip-trigger');
      expect(trigger).toContain('aria-expanded="false"');
      expect(trigger).toContain(`aria-controls="${id}"`);
      expect(trigger).toMatch(new RegExp(`aria-describedby="[^"]*\\b${id}\\b[^"]*"`));
      const label = /aria-label="([^"]+)"/.exec(trigger)?.[1] ?? "";
      expect(label.trim().length).toBeGreaterThan(0);
    }
    expect(html.match(/data-sync-history-tooltip-trigger/g) ?? []).toHaveLength(EXPECTED_IDS.length);
    expect(html.match(/data-sync-history-tooltip-panel/g) ?? []).toHaveLength(EXPECTED_IDS.length + 1);
    expect(html.match(/class="sync-history-info"/g) ?? []).toHaveLength(EXPECTED_IDS.length);
  });

  it("usa IDs únicos nos tooltips de ação, sem gatilho de informação nem aria-expanded", () => {
    const html = renderPrivacyHtml({}, {
      configured: true,
      url: "https://hooks.example.test/outbound",
      enabled: false,
      chatScope: "allowed",
      chatKind: "all",
      mentionsOnly: false,
      maskedSecret: "whsec_…1234",
      consecutiveFailures: 10,
      disabledReason: "consecutive_failures",
      disabledAt: "2027-01-01T12:00:00.000Z",
      lastDeliveryAt: "2027-01-01T12:00:00.000Z",
      lastDeliveryOk: false,
      lastHttpStatus: 500,
      lastError: "O receptor respondeu HTTP 500.",
      revealedSecret: "whsec_segredoExibidoUmaVez123456",
    });
    const COPY_TOOLTIP_ID = "outbound-webhook-copy-tooltip";
    expect(html.match(new RegExp(`id="${COPY_TOOLTIP_ID}"`, "g")) ?? []).toHaveLength(1);
    const copyPanel = extractPanel(html, COPY_TOOLTIP_ID);
    expect(copyPanel).toContain('role="tooltip"');
    expect(copyPanel).toContain("data-sync-history-tooltip-panel");
    expect(copyPanel).toMatch(/\bhidden\b/);
    expect(copyPanel).toContain("Copiar segredo");
    const copyButtonMatch = /<button[^>]*aria-label="Copiar segredo"[^>]*>([\s\S]*?)<\/button>/.exec(html);
    expect(copyButtonMatch).not.toBeNull();
    expect(copyButtonMatch![0]).toContain('type="button"');
    expect(copyButtonMatch![0]).not.toContain("formaction=");
    expect(copyButtonMatch![0]).toContain(`aria-describedby="${COPY_TOOLTIP_ID}"`);
    expect(copyButtonMatch![0]).toContain("data-outbound-copy");
    expect(copyButtonMatch![0]).not.toContain("data-sync-history-tooltip-trigger");
    expect(copyButtonMatch![1]).toContain("<svg");
    expect(copyButtonMatch![1]).toContain('aria-hidden="true"');
    for (const id of ACTION_TOOLTIP_IDS) {
      expect(html.match(new RegExp(`id="${id}"`, "g")) ?? [], `id duplicado: ${id}`).toHaveLength(1);
      const panel = extractPanel(html, id);
      expect(panel).toContain('role="tooltip"');
      expect(panel).toContain("data-sync-history-tooltip-panel");
      expect(panel).toMatch(/\bhidden\b/);
      expect(panel.replace(/<[^>]+>/g, "").trim().length).toBeGreaterThan(0);

      const buttonMatch = new RegExp(`<button[^>]*aria-describedby="${id}"[^>]*>([\\s\\S]*?)<\\/button>`).exec(html);
      expect(buttonMatch, `gatilho de ${id} não encontrado`).not.toBeNull();
      const trigger = buttonMatch![0];
      const inner = buttonMatch![1]!;
      expect(trigger).toContain('type="submit"');
      expect(trigger).toContain("data-sync-history-tooltip-action-trigger");
      expect(trigger).not.toContain("data-sync-history-tooltip-trigger");
      expect(trigger).not.toContain("aria-expanded");
      expect(trigger).not.toMatch(/\stitle=/);
      const form = ACTION_FORMS[id];
      expect(trigger).toContain(`form="${form.id}"`);
      expect(trigger).toContain(`formaction="${form.action}"`);
      expect(trigger).toContain('formmethod="post"');
      expect(/aria-label="([^"]+)"/.exec(trigger)?.[1]?.trim().length ?? 0).toBeGreaterThan(0);
      expect(inner).toContain("<svg");
      expect(inner).toContain('aria-hidden="true"');
      expect(inner.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "").trim()).toBe("");
    }
    expect(html.match(/data-sync-history-tooltip-trigger/g) ?? []).toHaveLength(EXPECTED_IDS.length);
    expect(html.match(/data-sync-history-tooltip-action-trigger/g) ?? []).toHaveLength(ACTION_TOOLTIP_IDS.length + 1);
    expect(html).toContain('aria-label="Reativar webhook"');
    expect(html).toContain('aria-label="Ativar webhook"');
    const deleteButton = /<button[^>]*aria-describedby="outbound-webhook-delete-tooltip"[^>]*>/.exec(html)?.[0] ?? "";
    expect(deleteButton).toContain("btn-danger");
  });

  it("mostra resumos curtos fora dos painéis e detalhes longos apenas dentro deles", () => {
    const html = renderPrivacyHtml();
    const visible = visibleWithoutPanels(html);

    expect(visible).not.toContain("Pede ao celular as mensagens recentes das conversas liberadas.");
    const syncPanel = extractPanel(html, "sync-history-tooltip");
    expect(syncPanel).toContain("A referência técnica (identificador, direção e horário, sem conteúdo)");
    expect(syncPanel).toContain("memória temporária");
    const cases: Array<{ id: string; summary: string; details: string[]; hiddenFromVisible: string[] }> = [
      {
        id: "privacy-open-source-tooltip",
        summary: "Audite ou hospede no seu servidor.",
        details: ["projeto open source sob licença MIT", "self-hosted"],
        hiddenFromVisible: ["projeto open source sob licença MIT"],
      },
      {
        id: "outbound-webhook-intro-tooltip",
        summary: "Avisa sua URL em contato ou grupo liberado, sem enviar o conteúdo.",
        details: [
          "conversa liberada, isto é, contato individual ou grupo",
          "não leva texto, mídia, legenda nem telefone do remetente",
          "chat_id",
          "get_messages",
          "60 segundos",
        ],
        hiddenFromVisible: ["não leva texto, mídia, legenda nem telefone do remetente"],
      },
      {
        id: "outbound-webhook-url-tooltip",
        summary: "Use uma URL HTTPS pública.",
        details: ["HTTPS pública", "locais, privados ou reservados", "redirecionamentos não são seguidos"],
        hiddenFromVisible: ["redirecionamentos não são seguidos"],
      },
      {
        id: "outbound-webhook-mentions-tooltip",
        summary: "Menções gerais não contam.",
        details: ["Menção direta é típica de grupos", "@todos", "@all"],
        hiddenFromVisible: ["Menção direta é típica de grupos"],
      },
      {
        id: "outbound-webhook-chat-kind-tooltip",
        summary: "O padrão avisa contatos e grupos.",
        details: [
          "Contatos e grupos mantém o comportamento atual.",
          "Só contatos ignora grupos.",
          "Só grupos ignora conversas individuais.",
          "combina com o filtro de conversas liberadas",
        ],
        hiddenFromVisible: ["Só contatos ignora grupos."],
      },
      {
        id: "outbound-webhook-tags-tooltip",
        summary: "Avisar quando a conversa tiver qualquer uma das tags selecionadas.",
        details: [
          "Selecione as tags para receber avisos somente dessas conversas e grupos.",
          "Sem seleção, valem apenas os outros filtros.",
        ],
        hiddenFromVisible: ["Selecione as tags para receber avisos somente dessas conversas e grupos."],
      },
      {
        id: "outbound-webhook-signing-tooltip",
        summary: "Avisos assinados; histórico sem conteúdo.",
        details: ["HMAC-SHA256", "300 segundos", "20 entregas", "nunca inclui o conteúdo"],
        hiddenFromVisible: ["HMAC-SHA256"],
      },
      {
        id: "privacy-media-tooltip",
        summary: "Sem guardar mídias. Transcrição desativada.",
        details: ["Imagens, vídeos, áudios, documentos e figurinhas não ficam guardados", "nenhum áudio é enviado a terceiros"],
        hiddenFromVisible: ["Imagens, vídeos, áudios, documentos e figurinhas não ficam guardados"],
      },
    ];

    for (const item of cases) {
      expect(visible).toContain(item.summary);
      const panel = extractPanel(html, item.id);
      for (const detail of item.details) {
        expect(panel, `detalhe ausente em ${item.id}`).toContain(detail);
      }
      for (const hidden of item.hiddenFromVisible) {
        expect(visible, `detalhe vazou para o resumo de ${item.id}`).not.toContain(hidden);
      }
    }
    expect(html).toContain('aria-describedby="outbound-webhook-url-hint outbound-webhook-url-tooltip"');
    expect(html).toContain('id="outbound-webhook-url-hint"');
  });

  it("mantém seções curtas visíveis, sem popover extra, e gatilhos fora de botões, labels e option-cards", () => {
    const html = renderPrivacyHtml();
    const visible = visibleWithoutPanels(html);
    const visibleText = visible.replace(/<[^>]+>/g, "");
    for (const text of [
      "Apague o cache ou encerre a conexão agora.",
      "Limpar cache de mensagens",
      "Desconectar e apagar tudo agora",
      "Entenda os riscos da API não oficial",
      "Dados reais da sua conta, sem estimativas.",
      "AES-256-GCM",
      "só em memória, criptografado",
      "descartados após leitura",
      "via OAuth 2.1 + PKCE",
      "Conversas e grupos novos começam em só leitura; o envio fica bloqueado até você liberar por conversa.",
      "Só em memória, criptografado e com expiração automática.",
      "Quanto maior o prazo, mais conteúdo de mensagens fica retido na memória temporária até expirar.",
      "Conversas liberadas — contatos individuais e grupos, em “Só leitura” ou “Ler e enviar”.",
      "Somente “Ler e enviar” — contatos individuais e grupos com envio liberado.",
      "Somente quando eu for mencionado diretamente",
      "Tipo de conversa",
      "Contatos e grupos",
      "Só contatos",
      "Só grupos",
      "O padrão avisa contatos e grupos.",
      "Avisar quando a conversa tiver qualquer uma das tags selecionadas.",
      "Enviar nomes das tags no aviso",
      "Permitir que o assistente altere quais conversas geram avisos",
    ]) {
      expect(visibleText).toContain(text);
    }
    expect(html).toContain('href="/privacidade"');
    expect(html).toContain('href="/termos"');
    expect(html).toContain('href="/seguranca"');
    expect(html).toContain("Ver código no GitHub");
    expect(html).toContain('data-confirm-title="Limpar apenas o cache de mensagens?"');
    expect(html).toContain('data-confirm-title="Desconectar e apagar tudo agora?"');
    expect(html).not.toMatch(/\bRAM\b/);

    const triggerPattern = "data-sync-history-tooltip-trigger";
    const regularButtons = [...html.matchAll(/<button(?![^>]*data-sync-history-tooltip-trigger)[^>]*>[\s\S]*?<\/button>/g)];
    for (const match of regularButtons) {
      expect(match[0], "gatilho dentro de outro botão").not.toContain(triggerPattern);
    }
    const labels = [...html.matchAll(/<label\b[\s\S]*?<\/label>/g)];
    expect(labels.length).toBeGreaterThan(0);
    for (const match of labels) {
      expect(match[0], "gatilho dentro de label").not.toContain(triggerPattern);
    }
    const optionCards = [...html.matchAll(/<button[^>]*class="option-card[\s\S]*?<\/button>/g)];
    expect(optionCards.length).toBeGreaterThan(0);
    for (const match of optionCards) {
      expect(match[0], "gatilho dentro de option-card").not.toContain(triggerPattern);
    }
  });

  it("resume cada provedor de transcrição sem esconder o detalhe completo no popover", () => {
    const cases: Array<{
      config: Partial<AppConfig>;
      summary: string;
      details: string[];
    }> = [
      {
        config: { transcribeUrl: "http://transcribe-tinyasr:8000", transcribeProvider: "none" },
        summary: "Sem guardar mídias. Transcrição local no Zapiro.",
        details: ["TinyASR local", "Apache 2.0", "Silero VAD"],
      },
      {
        config: { transcribeUrl: "http://transcribe:8000", transcribeProvider: "none" },
        summary: "Sem guardar mídias. Transcrição local no Zapiro.",
        details: ["Whisper local", "sem serviço externo"],
      },
      {
        config: { transcribeUrl: "https://transcribe.example.test", transcribeProvider: "none" },
        summary: "Sem guardar mídias. Transcrição: serviço externo.",
        details: ["serviço configurado pelo operador (externo)", "buffer em memória é zerado"],
      },
      {
        config: { transcribeProvider: "deepgram", transcribeUrl: null },
        summary: "Sem guardar mídias. Transcrição: Deepgram (externa).",
        details: ["Deepgram (serviço externo)", "pt-BR", "buffer em memória é zerado"],
      },
      {
        config: { transcribeProvider: "openai", transcribeUrl: null },
        summary: "Sem guardar mídias. Transcrição: OpenAI (externa).",
        details: ["OpenAI / Whisper (serviço externo)", "português", "buffer em memória é zerado"],
      },
      {
        config: { transcribeProvider: "none", transcribeUrl: null },
        summary: "Sem guardar mídias. Transcrição desativada.",
        details: ["nenhum áudio é enviado a terceiros"],
      },
    ];

    for (const item of cases) {
      const html = renderPrivacyHtml(item.config);
      const visible = visibleWithoutPanels(html);
      expect(visible).toContain(item.summary);
      expect(visible).not.toContain("Imagens, vídeos, áudios, documentos e figurinhas não ficam guardados");
      const panel = extractPanel(html, "privacy-media-tooltip");
      for (const detail of item.details) {
        expect(panel, `detalhe ausente para ${item.summary}`).toContain(detail);
      }
    }
  });

  it("preserva CSS mobile e seletores do JS do tooltip existente", () => {
    const css = readFileSync(join(ROOT, "public/styles.css"), "utf8");
    const rowBlock = /\.privacy-info-row\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rowBlock).toContain("flex-wrap: nowrap");
    const rowTextBlock = /\.privacy-info-row > p,\s*\.privacy-info-row > span\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rowTextBlock).toContain("flex: 0 1 auto");
    expect(rowTextBlock).toContain("min-width: 0");
    const rowInfoBlock = /\.privacy-info-row > \.sync-history-info\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rowInfoBlock).toContain("flex-shrink: 0");
    const tooltipBlock = /\.sync-history-tooltip\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(tooltipBlock).toContain("position: fixed");
    expect(tooltipBlock).toContain("overflow-wrap: anywhere");

    const mobileBlock =
      /@media \(max-width: 760px\) \{\s*\.sync-history-info-trigger\s*\{[\s\S]*?\}\s*\.sync-history-tooltip\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(mobileBlock).toContain("left: 12px");
    expect(mobileBlock).toContain("right: 12px");

    const iconButtonBlock = /\.btn\.outbound-webhook-icon-btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(iconButtonBlock).toContain("width: 36px");
    expect(iconButtonBlock).toContain("height: 36px");
    const iconButtonMobile = /@media \(max-width: 760px\) \{\s*\.btn\.outbound-webhook-icon-btn\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(iconButtonMobile).toContain("width: 40px");
    expect(iconButtonMobile).toContain("height: 40px");
    expect(css).toMatch(/\.btn\.outbound-webhook-icon-btn:focus-visible\s*\{[^}]*outline:\s*2px solid/);

    const js = readFileSync(join(ROOT, "public/app.js"), "utf8");
    expect(js).toContain("data-sync-history-tooltip");
    expect(js).toContain("data-sync-history-tooltip-action-trigger");
    expect(js).toContain('pointerType === "touch"');
    expect(js).toContain("aria-expanded");
    expect(js).toContain("Escape");
    expect(js).toContain("CLOSE_DELAY_MS");
    expect(js).toContain("LONG_PRESS_MS");
    expect(js).toContain("zapiro:close-tooltips");
  });
});
