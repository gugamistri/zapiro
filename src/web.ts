import type { AppConfig, ChatPermission, PermissionMode, RetentionHours } from "./config.js";
import { FEEDBACK_ERRORS, FEEDBACK_MAX_CHARS } from "./feedback.js";
import { isTinyAsrTranscriptionUrl, localTranscriptionEnabled, mcpResourceUrl } from "./config.js";
import { canRead } from "./permissions.js";
import { COUNTRY_OPTIONS, findCountry, inferCountryCode, isLidJid, nationalPhonePart } from "./phone.js";
import type { OutboundWebhookPanelData } from "./outbound-webhook.js";
import type { ActiveAgentRow, AssistantTagActivityRecord, ChatListCounts, ChatPageResult, ChatPageTag, ChatRow, McpUsageSummary, PrivacySummary, TagOrigin } from "./store.js";
import {
  isTagColorKey,
  resolveTagColor,
  TAG_ERROR_INTERNAL,
  TAG_HEX_INPUT_RE,
  TAG_PALETTE,
  TAG_PALETTE_LIST,
  type TagColorKey,
  type TagStoredColorKey,
} from "./tags.js";
import {
  avatarColorIndex,
  baseDocument,
  brandMarkup,
  esc,
  formatDateTime,
  formatShortTime,
  ICONS,
  OPEN_SOURCE_URL,
  initialsFromLabel,
  chatDisplayLabel,
  obfuscatePhone,
  versionedAssetUrl,
} from "./views/layout.js";

// Reexporta os helpers de formatação para a API (/api/chats) usar a mesma
// lógica do SSR, sem duplicação.
export {
  avatarColorIndex,
  chatDisplayLabel,
  formatShortTime,
  initialsFromLabel,
  obfuscatePhone,
} from "./views/layout.js";

export type PanelTab = "conversas" | "grupos" | "agentes" | "privacidade";

export interface ChatTagPanelItem {
  id: string;
  name: string;
  color_key: TagStoredColorKey;
  color_hex: string | null;
  created_by: TagOrigin;
  created_by_client_name: string | null;
  updated_by: TagOrigin;
  chat_count: number;
  used_in_webhook: boolean;
}

export interface ChatTagsPanelForm {
  mode: "create" | "edit";
  tagId: string | null;
  name: string;
  color: string;
}

export interface ChatTagsPanelData {
  tags: ChatTagPanelItem[];
  assistantEnabled: boolean;
  activity: AssistantTagActivityRecord | null;
  noticeCode?: string;
  error?: string | null;
  errorLinkHref?: string | null;
  errorLinkLabel?: string | null;
  form?: ChatTagsPanelForm | null;
  loadError?: boolean;
}

function appHeader(input: {
  email: string;
  phone: string | null;
  activeTab?: PanelTab;
  connected?: boolean;
  /** Etapa do pareamento (só na tela de conexão): 1 = informar número, 2 = confirmar no WhatsApp. */
  pairingStep?: 1 | 2;
  /** Dados do popover do status do número (só no painel conectado). */
  statusDetails?: PhoneStatusDetails;
}): string {
  const connected = input.connected !== false;
  const tab = input.activeTab;
  const navItem = (target: PanelTab, icon: string, label: string) => {
    const active = tab === target;
    return `<a href="/?tab=${target}"${active ? ` class="is-active" aria-current="page"` : ""}>${icon}<span>${label}</span></a>`;
  };
  const nav = tab
    ? `<nav class="app-nav" aria-label="Áreas do painel">
        ${navItem("conversas", ICONS.chat, "Contatos")}
        ${navItem("grupos", ICONS.users, "Grupos")}
        ${navItem("agentes", ICONS.bot, "Agentes")}
        ${navItem("privacidade", ICONS.shield, "Privacidade")}
      </nav>`
    : "";
  const pairingStep = input.pairingStep === 2 ? 2 : 1;
  const connLabel = connected
    ? esc(input.phone ? obfuscatePhone(input.phone) : "WhatsApp conectado")
    : pairingStep === 2
      ? "Passo 2 de 2 · Confirme no WhatsApp"
      : "Passo 1 de 2 · Conecte seu WhatsApp";
  return `<a class="skip-link" href="#main-content">Pular para o conteúdo principal</a>
  <header class="app-topbar">
    <div class="app-topbar-inner">
      <div class="app-topbar-left">
        ${brandMarkup("/")}
        ${input.statusDetails && connected && tab
          ? phoneStatusPopover(connLabel, input.statusDetails)
          : `<span class="conn-pill">
          <span class="status-dot${connected ? "" : " warn"}" aria-hidden="true"></span>
          <span class="conn-pill-label">${connLabel}</span>
          ${connected ? `<span class="sr-only">— conectado</span>` : ""}
        </span>`}
      </div>
      ${nav}
      <div class="app-topbar-right">
        ${tab ? `<button type="button" class="topbar-icon-btn" data-settings-open aria-label="Configurações globais" title="Configurações globais" aria-haspopup="dialog" aria-controls="settings-modal">${ICONS.settings}</button>` : ""}
        <span class="app-email" title="${esc(input.email)}">${esc(input.email)}</span>
        <form method="post" action="/logout">
          <button class="btn btn-ghost-dark btn-sm" type="submit" aria-label="Sair da conta">${ICONS.logout}<span class="btn-label">Sair</span></button>
        </form>
      </div>
    </div>
  </header>`;
}


/** Dados exibidos ao tocar no status do número conectado no topo do painel. */
export interface PhoneStatusDetails {
  retention: number;
  usage: McpUsageSummary;
  permissions: { reply: number; read: number; blocked: number };
}

const PANEL_TIME_ZONE = "America/Sao_Paulo";

/** Tempo relativo curto em PT-BR ("agora", "há 5 min", "há 3 h", "ontem", "há 4 dias"). */
export function formatRelativeTime(value: Date | string | null, now = new Date()): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const diffMs = Math.max(0, now.getTime() - date.getTime());
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "agora";
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "ontem";
  return `há ${days} dias`;
}

function formatAbsoluteTime(value: Date): string {
  return value.toLocaleString("pt-BR", {
    timeZone: PANEL_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function retentionLabel(hours: number): string {
  switch (hours) {
    case 1:
      return "1 hora";
    case 6:
      return "6 horas";
    case 24:
      return "24 horas";
    case 72:
      return "3 dias";
    case 120:
      return "5 dias";
    case 168:
      return "7 dias";
    default:
      return "24 horas";
  }
}

function phoneStatusPopover(connLabel: string, details: PhoneStatusDetails): string {
  const { usage, permissions } = details;
  const lastCall = usage.lastCallAt
    ? `<time datetime="${esc(usage.lastCallAt.toISOString())}" title="${esc(formatAbsoluteTime(usage.lastCallAt))}">${esc(formatRelativeTime(usage.lastCallAt))}</time>${usage.lastClientName ? ` · <span class="conn-popover-client">${esc(usage.lastClientName)}</span>` : ""}`
    : "Nenhuma chamada recente";
  return `<div class="conn-status" data-conn-status>
          <button type="button" class="conn-pill conn-pill-btn" data-conn-status-toggle aria-expanded="false" aria-haspopup="dialog" aria-controls="conn-status-popover" aria-label="Status do WhatsApp ${connLabel}, conectado. Ver uso e opções">
            <span class="status-dot" aria-hidden="true"></span>
            <span class="conn-pill-label">${connLabel}</span>
            <span class="conn-pill-chevron" aria-hidden="true">▾</span>
          </button>
          <div class="conn-popover" id="conn-status-popover" role="dialog" aria-labelledby="conn-status-title" hidden>
            <div class="conn-popover-head">
              <div>
                <h2 id="conn-status-title" class="conn-popover-title"><span class="status-dot" aria-hidden="true"></span> WhatsApp conectado</h2>
                <p class="conn-popover-sub"><span class="conn-popover-phone">${connLabel}</span> · Cache em memória: ${esc(retentionLabel(details.retention))}</p>
              </div>
              <button type="button" class="conn-popover-close" data-conn-status-close aria-label="Fechar detalhes da conexão" title="Fechar (Esc)">×</button>
            </div>

            <section class="conn-popover-section" aria-labelledby="conn-status-usage">
              <h3 id="conn-status-usage" class="conn-popover-kicker">Uso pelo assistente · últimos 7 dias</h3>
              <dl class="conn-popover-stats">
                <div><dt>Consultas do assistente</dt><dd data-stat="queries">${usage.queries7d}</dd></div>
                <div><dt>Mensagens enviadas</dt><dd data-stat="sent">${usage.sentMessages7d}</dd></div>
              </dl>
              <p class="conn-popover-last"><span>Última chamada:</span> ${lastCall}</p>
            </section>

            <section class="conn-popover-section" aria-labelledby="conn-status-perms">
              <h3 id="conn-status-perms" class="conn-popover-kicker">Permissões das conversas</h3>
              <ul class="conn-popover-perms">
                <li><span class="perm-dot perm-dot-reply" aria-hidden="true"></span><strong data-perm="reply">${permissions.reply}</strong> Com envio</li>
                <li><span class="perm-dot perm-dot-read" aria-hidden="true"></span><strong data-perm="read">${permissions.read}</strong> Só leitura</li>
                <li><span class="perm-dot perm-dot-blocked" aria-hidden="true"></span><strong data-perm="blocked">${permissions.blocked}</strong> Bloqueadas</li>
              </ul>
            </section>

            <div class="conn-popover-foot">
              <form method="post" action="/wipe" data-confirm-title="Desconectar e apagar tudo agora?" data-confirm-body="Encerra a sessão no WhatsApp, remove a integração não oficial, revoga os agentes OAuth e apaga chats, mensagens e registros de envio, incluindo a configuração e o histórico do webhook de saída. Também apaga suas tags e o filtro de tags do webhook." data-confirm-label="Sim, desconectar e apagar tudo">
                <button class="btn btn-danger-outline btn-sm conn-popover-disconnect" type="submit">Desconectar WhatsApp</button>
              </form>
              <p class="conn-popover-hint">Desconecta o WhatsApp do Zapiro e apaga os dados guardados. Pedimos confirmação antes.</p>
            </div>
          </div>
        </div>`;
}

function layout(title: string, body: string, bodyClass = ""): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} — Zapiro</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="stylesheet" href="${versionedAssetUrl("styles.css")}">
</head>
<body${bodyClass ? ` class="${esc(bodyClass)}"` : ""}>
  <main>${body}</main>
</body>
</html>`;
}

interface ClerkAuthPageInput {
  next: string;
  publishableKey: string | null;
  frontendApi: string | null;
  notice?: string;
}

function authAlternatePath(targetPath: "/login" | "/signup", next: string): string {
  return next === "/" ? targetPath : `${targetPath}?next=${encodeURIComponent(next)}`;
}

function clerkAuthPage(mode: "sign-in" | "sign-up", input: ClerkAuthPageInput): string {
  const isSignUp = mode === "sign-up";
  const title = isSignUp ? "Criar conta" : "Entrar";
  const mountId = isSignUp ? "clerk-sign-up" : "clerk-sign-in";
  const alternateUrl = authAlternatePath(isSignUp ? "/login" : "/signup", input.next);
  const switchHtml = isSignUp
    ? `Já tem conta? <a href="${esc(alternateUrl)}">Entrar</a>`
    : `Não tem conta? <a href="${esc(alternateUrl)}">Criar conta</a>`;

  if (!input.publishableKey || !input.frontendApi) {
    return layout(title, `
    <section class="card stack login-card">
      <h1>${esc(title)}</h1>
      <p>Configure <code>CLERK_PUBLISHABLE_KEY</code> e <code>CLERK_SECRET_KEY</code> para autenticar.</p>
      ${input.notice ? `<p class="notice">${esc(input.notice)}</p>` : ""}
      <p class="auth-switch">${switchHtml}</p>
    </section>`, "login-body");
  }

  const boot = {
    mode,
    mountId,
    next: input.next,
    alternateUrl,
    publishableKey: input.publishableKey,
    frontendApi: input.frontendApi,
  };
  const serializedBoot = JSON.stringify(boot).replace(/</g, "\\u003c");

  return layout(title, `
    <section class="auth-shell">
      <h1 class="sr-only">${esc(title)}</h1>
      ${input.notice ? `<p class="notice">${esc(input.notice)}</p>` : ""}
      <div id="${esc(mountId)}" class="clerk-mount"></div>
      <p class="auth-switch">${switchHtml}</p>
      <p class="auth-back"><a href="/">← Voltar para o início</a></p>
    </section>
    <script type="module">
      const boot = ${serializedBoot};
      const CLERK_THEME = {
        colorPrimary: "#047857",
        colorText: "#18181b",
        colorTextSecondary: "#52525b",
        colorBackground: "#ffffff",
        colorInputBackground: "#ffffff",
        colorInputText: "#18181b",
        colorDanger: "#b91c1c",
        borderRadius: "8px",
        fontFamily: '"Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      };
      const loadScript = (src, publishableKey) => new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.async = true;
        script.crossOrigin = "anonymous";
        if (publishableKey) script.setAttribute("data-clerk-publishable-key", publishableKey);
        script.onload = resolve;
        script.onerror = () => reject(new Error("Falha ao carregar o Clerk"));
        document.head.appendChild(script);
      });
      try {
        await loadScript("https://" + boot.frontendApi + "/npm/@clerk/ui@1/dist/ui.browser.js");
        await loadScript("https://" + boot.frontendApi + "/npm/@clerk/clerk-js@6/dist/clerk.browser.js", boot.publishableKey);
        const { ptBR } = await import("/assets/clerk-pt-BR.mjs");
        const clerk = window.Clerk;
        await clerk.load({
          ui: { ClerkUI: window.__internal_ClerkUICtor },
          localization: {
          ...ptBR,
          formFieldInputPlaceholder__signUpPassword: ptBR.formFieldInputPlaceholder__signUpPassword ?? "Crie uma senha",
          formFieldInputPlaceholder__firstName: "Primeiro nome",
          formFieldInputPlaceholder__lastName: "Sobrenome",
        },
        });
        if (clerk.isSignedIn) {
          location.replace(boot.next);
        } else if (boot.mode === "sign-up") {
          clerk.mountSignUp(document.getElementById(boot.mountId), {
            signInUrl: boot.alternateUrl,
            forceRedirectUrl: boot.next,
            signInForceRedirectUrl: boot.next,
            fallbackRedirectUrl: boot.next,
            signInFallbackRedirectUrl: boot.next,
            appearance: {
              variables: CLERK_THEME,
              elements: {
                footerAction__signUp: { display: "none" },
              },
            },
          });
        } else {
          clerk.mountSignIn(document.getElementById(boot.mountId), {
            signUpUrl: boot.alternateUrl,
            forceRedirectUrl: boot.next,
            signUpForceRedirectUrl: boot.next,
            fallbackRedirectUrl: boot.next,
            signUpFallbackRedirectUrl: boot.next,
            appearance: {
              variables: CLERK_THEME,
              elements: {
                footerAction__signIn: { display: "none" },
              },
            },
          });
        }
      } catch (error) {
        const notice = document.createElement("p");
        notice.className = "notice";
        notice.textContent = error instanceof Error ? error.message : "Não foi possível abrir a autenticação.";
        document.querySelector(".auth-shell")?.appendChild(notice);
      }
    </script>`, "login-body");
}

export function loginPage(input: ClerkAuthPageInput): string {
  return clerkAuthPage("sign-in", input);
}

export function signupPage(input: ClerkAuthPageInput): string {
  return clerkAuthPage("sign-up", input);
}

export function clerkLogoutPage(input: { publishableKey: string; frontendApi: string }): string {
  const boot = {
    publishableKey: input.publishableKey,
    frontendApi: input.frontendApi,
  };
  return layout("Saindo", `
    <section class="card stack login-card">
      <h1>Saindo</h1>
      <p>Encerrando a sessão…</p>
      <noscript><p><a href="/">Voltar para o início</a></p></noscript>
    </section>
    <script type="module">
      const boot = ${JSON.stringify(boot)};
      const loadScript = (src, publishableKey) => new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.async = true;
        script.crossOrigin = "anonymous";
        if (publishableKey) script.setAttribute("data-clerk-publishable-key", publishableKey);
        script.onload = resolve;
        script.onerror = () => reject(new Error("Falha ao carregar o Clerk"));
        document.head.appendChild(script);
      });
      // A sessão já foi revogada no servidor pelo POST /logout; no Clerk JS v6,
      // signOut() pode resolver sem navegar quando não há sessão ativa no navegador.
      // Por isso sempre forçamos a volta para a home logo depois.
      const HOME = "/";
      let redirected = false;
      const goHome = () => {
        if (redirected) return;
        redirected = true;
        clearTimeout(fallback);
        location.replace(HOME);
      };
      // Rede de segurança: script do Clerk lento ou bloqueado nunca prende o usuário aqui.
      const fallback = setTimeout(goHome, 3000);
      try {
        await loadScript("https://" + boot.frontendApi + "/npm/@clerk/ui@1/dist/ui.browser.js");
        await loadScript("https://" + boot.frontendApi + "/npm/@clerk/clerk-js@6/dist/clerk.browser.js", boot.publishableKey);
        await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
        await window.Clerk.signOut({ redirectUrl: HOME });
      } catch {
        // Mesmo se o Clerk falhar, a sessão do servidor já foi encerrada.
      }
      goHome();
    </script>`, "login-body");
}

/**
 * Formulário curto de feedback (painel e tela de conexão). POST /feedback com a
 * proteção CSRF padrão (mesma origem). `from` diz para onde voltar depois do envio.
 */
function feedbackForm(
  from: "panel" | "pairing",
  variant: "settings" | "card",
  options: { tab?: PanelTab; noticeCode?: string } = {},
): string {
  const id = `feedback-text-${from}`;
  const sectionId = from === "panel" && options.tab === "privacidade" ? ' id="privacy-feedback"' : "";
  const feedbackNotice = options.noticeCode?.startsWith("feedback_") && options.noticeCode !== "feedback_session_renewed"
    ? noticeMessage(options.noticeCode)
    : null;
  return `<section class="feedback-box feedback-box-${variant}"${sectionId} aria-labelledby="feedback-title-${from}">
      <h3 id="feedback-title-${from}">Enviar feedback</h3>
      <p class="feedback-desc">Conte se algo no Zapiro está funcionando bem ou não. Guardamos seu e-mail e o texto para melhorar o produto.</p>
      ${feedbackNotice ? inlineNoticeHtml(feedbackNotice) : ""}
      <form method="post" action="/feedback" class="feedback-form">
        <input type="hidden" name="from" value="${from}">
        ${from === "panel" ? `<input type="hidden" name="tab" value="${esc(options.tab ?? "conversas")}">` : ""}
        <label class="sr-only" for="${id}">Seu feedback sobre o Zapiro</label>
        <textarea id="${id}" name="text" rows="3" maxlength="${FEEDBACK_MAX_CHARS}" required placeholder="Ex.: a busca funcionou bem, mas a transcrição de áudio falhou..."></textarea>
        <div class="feedback-actions">
          <span class="feedback-hint">Até ${FEEDBACK_MAX_CHARS} caracteres. Não inclua conteúdo de conversas.</span>
          <button class="btn btn-secondary btn-sm" type="submit">Enviar feedback</button>
        </div>
      </form>
    </section>`;
}

function appFooterMini(config?: Pick<AppConfig, "controllerName" | "privacyContactEmail">): string {
  const email = config?.privacyContactEmail ?? "privacy@example.com";
  return `<footer class="app-footer-mini">
    <span>Serviço independente (API não oficial). Uso moderado recomendado — <a href="/termos#api-nao-oficial">entenda os riscos</a>.</span>
    <span>
      <a href="/seguranca">Segurança</a> ·
      <a href="/privacidade">Privacidade</a> ·
      <a href="/termos">Termos</a> ·
      <a href="mailto:${esc(email)}">${esc(email)}</a>
    </span>
  </footer>`;
}

function noticeMessage(code?: string): { kind: "ok" | "warn" | "info"; text: string } | null {
  const bulk = /^bulk_(blocked|read)_(\d+)$/.exec(code ?? "");
  if (bulk) {
    const total = bulk[2];
    const verb = bulk[1] === "read" ? "em só leitura" : "bloqueadas";
    return {
      kind: "ok",
      text: total === "0"
        ? "Nenhuma conversa no escopo escolhido."
        : `${total} conversa(s) ${verb}. Envio segue exigindo liberação individual.`,
    };
  }
  const synced = /^sync_history_requested_(\d+)$/.exec(code ?? "");
  if (synced) {
    const total = Number(synced[1]);
    return {
      kind: "ok",
      text: `Sincronização pedida ao celular para ${total} conversa(s) liberada(s). As mensagens chegam em alguns segundos e ficam só em memória, dentro do seu prazo de retenção.`,
    };
  }
  switch (code) {
    case "sync_history_disconnected":
      return { kind: "warn", text: "O WhatsApp não está conectado. Conecte o WhatsApp para sincronizar o histórico." };
    case "sync_history_no_anchor":
      return { kind: "info", text: "Ainda não há conversas liberadas com uma mensagem de referência para sincronizar. A referência técnica das conversas liberadas é mantida mesmo depois que as mensagens saem da memória temporária; ela só falta quando nunca houve mensagem conhecida nessa conversa desde que foi liberada ou quando a conversa foi bloqueada. Quando chegar uma mensagem nova, tente de novo." };
    case "sync_history_failed":
      return { kind: "warn", text: "Não foi possível pedir a sincronização agora. Tente novamente em instantes." };
    case "cache_cleared":
      return { kind: "ok", text: "Conteúdo das mensagens em cache apagado agora. A referência técnica criptografada das conversas liberadas permanece, e sua conexão e suas permissões foram mantidas." };
    case "agent_revoked":
      return { kind: "ok", text: "Acesso do agente revogado imediatamente. Ele não pode mais consultar seu WhatsApp." };
    case "retention_updated":
      return { kind: "ok", text: "Prazo de retenção atualizado e mensagens fora do novo prazo foram removidas." };
    case "mode_updated":
      return { kind: "ok", text: "Modo de acesso da conta atualizado." };
    case "bulk_updated":
      return { kind: "ok", text: "Permissões em lote aplicadas com sucesso." };
    case "wiped":
      return { kind: "info", text: "WhatsApp desconectado e todos os dados locais foram apagados." };
    case "outbound_saved":
      return { kind: "ok", text: "Webhook de saída salvo." };
    case "outbound_enabled":
      return { kind: "ok", text: "Webhook de saída ativado." };
    case "outbound_disabled":
      return { kind: "ok", text: "Webhook de saída desativado." };
    case "outbound_reactivated":
      return { kind: "ok", text: "Webhook de saída reativado. A contagem de falhas foi zerada." };
    case "outbound_deleted":
      return { kind: "ok", text: "Webhook de saída removido." };
    case "outbound_rotated":
      return { kind: "ok", text: "Segredo do webhook rotacionado." };
    case "outbound_test_sent":
      return { kind: "ok", text: "Evento de teste enviado." };
    case "outbound_test_failed":
      return { kind: "warn", text: "O evento de teste falhou. Veja o status da última entrega." };
    case "tag_created":
      return { kind: "ok", text: "Tag criada." };
    case "tag_updated":
      return { kind: "ok", text: "Tag atualizada." };
    case "tag_deleted":
      return { kind: "ok", text: "Tag excluída." };
    case "tags_assistant_updated":
      return { kind: "ok", text: "Opção de tags do assistente atualizada." };
    case "feedback_sent":
      return { kind: "ok", text: "Feedback enviado. Obrigado por ajudar a melhorar o Zapiro!" };
    case "feedback_empty":
      return { kind: "warn", text: FEEDBACK_ERRORS.empty };
    case "feedback_too_long":
      return { kind: "warn", text: FEEDBACK_ERRORS.too_long };
    case "feedback_rate_limited_hour":
      return { kind: "warn", text: FEEDBACK_ERRORS.rate_limited_hour };
    case "feedback_rate_limited_day":
      return { kind: "warn", text: FEEDBACK_ERRORS.rate_limited_day };
    case "feedback_duplicate":
      return { kind: "warn", text: FEEDBACK_ERRORS.duplicate };
    case "feedback_failed":
      return { kind: "warn", text: "Não foi possível enviar o feedback agora. Tente novamente em instantes." };
    case "outbound_session_renewed":
    case "sync_history_session_renewed":
    case "cache_session_renewed":
    case "wipe_session_renewed":
    case "mode_session_renewed":
    case "retention_session_renewed":
    case "feedback_session_renewed":
    case "tags_session_renewed":
      return { kind: "warn", text: "A ação não foi realizada porque a sessão precisou ser renovada. Tente novamente." };
    default:
      return null;
  }
}

function inlineNoticeHtml(notice: { kind: "ok" | "warn" | "info"; text: string }, extraClass = ""): string {
  const tone = notice.kind === "ok" ? "ok" : notice.kind === "warn" ? "warn" : "info";
  const role = notice.kind === "ok" || notice.kind === "info" ? "status" : "alert";
  return `<div class="callout callout-${tone} inline-notice${extraClass ? ` ${extraClass}` : ""}" role="${role}" data-inline-notice>${notice.kind === "ok" ? ICONS.check : notice.kind === "warn" ? ICONS.alert : ICONS.info}<div>${esc(notice.text)}</div></div>`;
}

function isChatTagNotice(code?: string): boolean {
  return code === "tag_created"
    || code === "tag_updated"
    || code === "tag_deleted"
    || code === "tags_assistant_updated"
    || code === "tags_session_renewed";
}

function isPrivacySectionNotice(code?: string): boolean {
  if (!code) return false;
  return code.startsWith("outbound_")
    || code.startsWith("sync_history_")
    || code === "cache_cleared"
    || code === "mode_updated"
    || code === "retention_updated"
    || code === "cache_session_renewed"
    || code === "wipe_session_renewed"
    || code === "mode_session_renewed"
    || code === "retention_session_renewed";
}

function pairingNoticeHtml(code?: string, placement: "top" | "bottom" = "bottom"): string {
  const isTopNotice = code === "wiped" || Boolean(code?.startsWith("sync_history_"));
  const isBottomNotice = Boolean(code?.startsWith("feedback_"));
  const allowed = placement === "top" ? isTopNotice : isBottomNotice;
  const notice = allowed ? noticeMessage(code) : null;
  if (!notice) return "";
  const tone = notice.kind === "ok" ? "ok" : notice.kind === "warn" ? "warn" : "info";
  const role = notice.kind === "warn" ? "alert" : "status";
  const icon = notice.kind === "ok" ? ICONS.check : notice.kind === "warn" ? ICONS.alert : ICONS.info;
  return `<div class="callout callout-${tone} notice-banner" role="${role}">${icon}<div>${esc(notice.text)}</div></div>`;
}

const GENERIC_PAIRING_ERROR = "Não foi possível iniciar a conexão agora. Tente novamente em instantes.";

/**
 * Erros de terceiros nunca expõem o fornecedor nem caminhos internos na
 * interface. Erros de validação nossos passam intactos.
 */
function publicErrorMessage(message: string): string {
  const trimmed = message.trim();
  const upstreamFailure =
    /falhou/i.test(trimmed) ||
    /wuzapi/i.test(trimmed) ||
    trimmed.includes("/");
  if (!trimmed || upstreamFailure) return GENERIC_PAIRING_ERROR;
  return trimmed;
}

export function pairingPage(input: {
  email: string;
  qr: string | null;
  code: string | null;
  phone: string | null;
  /** Valor exatamente como o usuário digitou (preservado após erro no POST). */
  phoneInput?: string | null;
  countryCode?: string | null;
  error?: string;
  activeMethod?: "phone" | "qr";
  config?: AppConfig;
  /** Código de aviso (ex.: resultado do envio de feedback). */
  noticeCode?: string;
}): string {
  // A rota decide o método padrão (mobile: código; desktop: QR); o fallback é o código.
  const activeMethod = input.activeMethod === "qr" ? "qr" : "phone";
  const selectedCountry = findCountry(input.countryCode) ?? findCountry(inferCountryCode(input.phone)) ?? COUNTRY_OPTIONS[0]!;
  const countryOptions = COUNTRY_OPTIONS.map((country) => (
    `<option value="${esc(country.code)}"${country.code === selectedCountry.code ? " selected" : ""}>${country.flag} +${esc(country.code)}</option>`
  )).join("");
  const acceptError = Boolean(input.error && input.error.includes("Marque a caixa de aceite"));
  const errorHtml = input.error
    ? `<div class="callout callout-danger" role="alert"${acceptError ? " data-pair-accept-error" : ""}>${ICONS.alert}<div>${esc(publicErrorMessage(input.error))}</div></div>`
    : "";
  // "phone" é o número salvo completo; "phoneInput" é o que o usuário digitou.
  // Só o número salvo precisa perder o DDI (o seletor já mostra o país).
  const phoneInputValue =
    input.phoneInput ?? (input.phone ? nationalPhonePart(selectedCountry.code, input.phone) : "");

  // Um código ativo só existe depois de um aceite válido: ao gerar outro código
  // (por exemplo, depois de expirar), o aceite continua marcado e não precisa ser refeito.
  const acceptedBefore = Boolean(input.code);
  const acceptRisk = (idSuffix: string) => `
    <label class="risk-ack" for="pair-accept-${idSuffix}">
      <input id="pair-accept-${idSuffix}" type="checkbox" name="accept_risk" value="1" required data-pair-accept${acceptedBefore ? " checked" : ""}>
      <span>Li e aceito os <a href="/termos" target="_blank" rel="noopener">Termos de Uso</a> e a <a href="/privacidade" target="_blank" rel="noopener">Política de Privacidade</a>, e entendo os <a href="/termos#api-nao-oficial" target="_blank" rel="noopener">riscos da API não oficial</a>.</span>
    </label>`;

  const codeGif = `<img src="/img/como-conectar-codigo.gif" alt="Passo a passo no WhatsApp para conectar por código de 8 dígitos" loading="lazy" decoding="async" class="pair-help-gif" width="420" height="640">`;

  const phoneHelp = `
    <details class="pair-help">
      <summary>Como conectar?</summary>
      <ol>
        <li>Informe o número e toque em <strong>Gerar código de 8 dígitos</strong>.</li>
        <li>No WhatsApp: <strong>Dispositivos conectados → Conectar dispositivo → Conectar com número de telefone</strong>.</li>
        <li>Digite no WhatsApp o código de 8 dígitos exibido aqui.</li>
      </ol>
      ${codeGif}
    </details>`;

  // Com o código ativo, o passo a passo fica aberto (inclusive para quem usa o mesmo celular).
  const codeSteps = `
    <div class="pair-steps pair-code-steps">
      <strong class="pair-steps-title">Como conectar no WhatsApp</strong>
      <ol>
        <li>Toque em <strong>Copiar código</strong>.</li>
        <li>Abra o <strong>WhatsApp</strong> → <strong>Dispositivos conectados</strong> → <strong>Conectar dispositivo</strong> → <strong>Conectar com número de telefone</strong>.</li>
        <li>Cole o código e volte para esta tela — a conexão confirma sozinha.</li>
      </ol>
    </div>
    <details class="pair-help">
      <summary>Ver demonstração</summary>
      ${codeGif}
    </details>`;

  const acceptHint = (text: string) =>
    `<p class="pair-accept-hint" id="pair-accept-hint-${text.includes("QR") ? "qr" : "phone"}" data-pair-accept-hint${acceptedBefore ? " hidden" : ""}>${text}</p>`;

  // O QR é pré-buscado mesmo no modo código; só conta como etapa 2 quando a aba QR está ativa.
  const pairingStep: 1 | 2 = input.code || (activeMethod === "qr" && input.qr) ? 2 : 1;

  const qrHelp = `
    <details class="pair-help">
      <summary>Como conectar?</summary>
      <ol>
        <li>Toque em <strong>Mostrar QR Code</strong>.</li>
        <li>No WhatsApp: <strong>Dispositivos conectados → Conectar dispositivo</strong>.</li>
        <li>Aponte a câmera para o código.</li>
      </ol>
      <img src="/img/como-conectar-qr.gif" alt="Passo a passo no WhatsApp para conectar por QR Code" loading="lazy" decoding="async" class="pair-help-gif" width="420" height="640">
    </details>`;

  const body = `
    ${appHeader({ email: input.email, phone: input.phone, connected: false, pairingStep })}
    <main class="pair-wrap">
      ${pairingNoticeHtml(input.noticeCode, "top")}
      <div class="pair-card pair-card-compact">
        <div class="pair-head">
          <h1>Conectar seu WhatsApp</h1>
        </div>

        ${errorHtml}

        <div class="tabs-bar" role="tablist" aria-label="Método de pareamento">
          <button type="button" class="tab-btn${activeMethod === "phone" ? " is-active" : ""}" data-pair-tab="phone" role="tab" aria-selected="${activeMethod === "phone"}">
            ${ICONS.phone} Código (8 dígitos)
          </button>
          <button type="button" class="tab-btn${activeMethod === "qr" ? " is-active" : ""}" data-pair-tab="qr" role="tab" aria-selected="${activeMethod === "qr"}">
            ${ICONS.qr} QR Code
          </button>
        </div>

        <section data-pair-panel="phone"${activeMethod === "phone" ? "" : ` class="hidden"`}>
          <div class="stack-md">
            <div class="pair-phone-form-wrap${input.code ? " hidden" : ""}" data-pair-phone-form${input.code ? " hidden" : ""}>
              <form method="post" action="/pair/phone" class="stack-md pair-form">
                <div class="field">
                  <label for="pair-phone">Número do WhatsApp</label>
                  <div class="pair-phone-row">
                    <select id="pair-country" name="country_code" class="select pair-country" aria-label="País (DDI)">
                      ${countryOptions}
                    </select>
                    <input id="pair-phone" class="input" name="phone" type="tel" inputmode="tel" autocomplete="tel-national" placeholder="(11) 99999-9999" value="${esc(phoneInputValue)}" required>
                  </div>
                </div>
                ${acceptRisk("phone")}
                <button class="btn btn-primary" type="submit" data-pair-submit aria-describedby="pair-accept-hint-phone"${acceptedBefore ? "" : " disabled"}>${ICONS.phone} ${input.code ? "Gerar novo código de 8 dígitos" : "Gerar código de 8 dígitos"}</button>
                ${acceptHint("Marque o aceite dos termos acima para liberar o código.")}
              </form>
            </div>
            ${input.code ? `
              <div class="pair-code-box">
                <span class="badge badge-navy">Digite este código no WhatsApp</span>
                <div class="pair-code" id="pair-code-value">${esc(input.code)}</div>
                <div class="pair-code-actions">
                  <button type="button" class="btn btn-soft btn-sm" data-copy="${esc(input.code.replace(/-/g, ""))}">${ICONS.copy} Copiar código</button>
                </div>
                <div class="pair-poll-row" role="status" aria-live="polite">
                  <span class="status-dot status-dot-warn" id="pair-poll-dot" aria-hidden="true"></span>
                  <span id="pair-poll-text">Aguardando confirmação no WhatsApp…</span>
                </div>
                <p class="pair-code-timer" id="pair-code-timer" data-pair-code-timer="120">Código válido por ~2:00</p>
                <button type="button" class="btn btn-soft btn-sm pair-code-toggle" data-pair-show-form>Gerar outro código</button>
              </div>
              ${codeSteps}` : phoneHelp}
          </div>
        </section>

        <section data-pair-panel="qr"${activeMethod === "qr" ? "" : ` class="hidden"`}>
          <div class="stack-md">
            <form method="post" action="/pair/qr" class="stack-md pair-form">
              ${acceptRisk("qr")}
              <button class="btn btn-primary" type="submit" data-pair-submit aria-describedby="pair-accept-hint-qr"${acceptedBefore ? "" : " disabled"}>${ICONS.qr} ${input.qr ? "Atualizar QR Code" : "Mostrar QR Code"}</button>
              ${acceptHint("Marque o aceite dos termos acima para liberar o QR Code.")}
            </form>
            ${input.qr ? `
              <div class="qr-frame">
                <img alt="QR Code do WhatsApp" src="${esc(input.qr)}">
              </div>` : ""}
            ${qrHelp}
          </div>
        </section>

        <span hidden data-pairing-poll="/api/pairing/status"></span>
      </div>

      <p class="pair-footnote">Conversas e grupos novos abrem em só leitura; você pode bloquear ou liberar o envio quando quiser.</p>
      ${pairingNoticeHtml(input.noticeCode, "bottom")}
      ${feedbackForm("pairing", "card")}
    </main>
    ${appFooterMini(input.config)}
    <div class="toast-root" id="toast-root" aria-live="polite"></div>`;

  return baseDocument({
    title: "Conectar WhatsApp",
    bodyClass: "app-body",
    includeScript: true,
    body,
  });
}

function permIconHtml(permission: ChatPermission, readable: boolean): string {
  if (permission === "reply") {
    return `<span class="perm-icon perm-icon-reply" data-perm-icon-for role="img" aria-label="Ler e enviar" title="Ler e enviar">${ICONS.send}</span>`;
  }
  // Ícones unificados: só leitura é sempre o olho; bloqueado/sem acesso é sempre o círculo cortado (nunca olho cortado).
  if (permission === "read" && readable) {
    return `<span class="perm-icon perm-icon-read" data-perm-icon-for role="img" aria-label="Só leitura" title="Só leitura">${ICONS.eye}</span>`;
  }
  return `<span class="perm-icon perm-icon-blocked" data-perm-icon-for role="img" aria-label="Bloqueado" title="Bloqueado">${ICONS.ban}</span>`;
}

const SELECT_CHECK_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
const BULK_CLOSE_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
const BULK_TAGS_ICON = `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z"/><circle cx="7" cy="7" r="1.1"/></svg>`;

function renderChatTagChips(tags: ChatPageTag[] | undefined): string {
  if (!tags || tags.length === 0) return "";
  const shown = tags.slice(0, 3);
  const extra = tags.length - shown.length;
  const chips = shown.map((tag) => {
    const color = resolveTagColor(tag.colorKey, tag.colorHex);
    const cls = color.key === "custom"
      ? "tag-chip tag-chip-custom chat-tag-chip"
      : `tag-chip tag-chip-${color.key} chat-tag-chip`;
    const style = color.key === "custom"
      ? ` style="background:${esc(color.bg)};color:${esc(color.fg)}"`
      : "";
    return `<span class="${cls}" title="${esc(tag.name)}"${style}>${esc(tag.name)}</span>`;
  }).join("");
  const extraNames = tags.slice(3).map((tag) => tag.name).join(", ");
  const more = extra > 0
    ? `<span class="chat-tag-more" title="${esc(extraNames)}">+${extra}</span>`
    : "";
  return `<span class="chat-tag-row" aria-label="${esc(`Tags: ${tags.map((tag) => tag.name).join(", ")}`)}">${chips}${more}</span>`;
}

function renderChatListItem(chat: ChatRow & { opaqueId: string; tags?: ChatPageTag[] }, mode: PermissionMode, _selected: boolean): string {
  const label = chatDisplayLabel({ name: chat.name, jid: chat.jid, is_group: chat.is_group });
  // @lid não é telefone: não inventa uma máscara 4+4 para um identificador interno.
  const maskedPhone = chat.is_group || isLidJid(chat.jid) ? "" : obfuscatePhone(chat.jid);
  const showPhoneSubline = !chat.is_group && Boolean(maskedPhone) && label !== maskedPhone;
  const initials = initialsFromLabel(label);
  const colorIdx = avatarColorIndex(chat.jid);
  const time = formatShortTime(chat.last_message_at);
  const readable = canRead(mode, { jid: chat.jid, isGroup: chat.is_group, permission: chat.permission });
  const iso = chat.last_message_at ? new Date(chat.last_message_at).toISOString() : "";
  const tags = chat.tags ?? [];
  const searchTokens = [
    label,
    showPhoneSubline ? maskedPhone : "",
    chat.is_group ? "grupo" : "individual",
    ...tags.map((tag) => tag.name),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const tagIds = JSON.stringify(tags.map((tag) => tag.id));
  const assistantTagIds = JSON.stringify(tags.filter((tag) => tag.linkCreatedBy === "assistant").map((tag) => tag.id));

  // Linha limpa estilo WhatsApp: nome + horário em cima; número 4+4 à esquerda e ícone de permissão à direita embaixo.
  return `<li
      class="chat-item"
      data-chat-id="${esc(chat.opaqueId)}"
      data-chat-label="${esc(label)}"
      data-chat-group="${chat.is_group ? "1" : "0"}"
      data-chat-perm="${esc(chat.permission)}"
      data-chat-search="${esc(searchTokens)}"
      data-chat-tags="${esc(tagIds)}"
      data-chat-assistant-tags="${esc(assistantTagIds)}">
    <label class="chat-row" title="Selecionar ${esc(label)}">
      <input type="checkbox" data-chat-check="${esc(chat.opaqueId)}" aria-label="Selecionar ${esc(label)}">
      <span class="avatar avatar-${colorIdx}" aria-hidden="true">
        ${esc(initials)}
        ${chat.is_group ? `<span class="avatar-group-dot">${ICONS.users}</span>` : ""}
        <span class="avatar-check" aria-hidden="true">${SELECT_CHECK_ICON}</span>
      </span>
      <span class="chat-meta">
        <span class="chat-top-row">
          <span class="chat-name">${esc(label)}</span>
          ${iso ? `<time class="chat-time" datetime="${esc(iso)}">${esc(time)}</time>` : `<span class="chat-time">—</span>`}
        </span>
        <span class="chat-sub-row">
          ${showPhoneSubline ? `<span class="chat-phone">${esc(maskedPhone)}</span>` : `<span class="chat-phone chat-phone-empty" aria-hidden="true"></span>`}
          ${permIconHtml(chat.permission, readable)}
        </span>
        ${renderChatTagChips(tags)}
      </span>
    </label>
  </li>`;
}

function renderGeneralSettings(input: { mode: PermissionMode; summary: PrivacySummary; tab?: PanelTab; noticeCode?: string }): string {
  const readableNow = input.summary.readOnlyChats + input.summary.replyChats;
  const action = (
    scope: "all" | "groups" | "individuals",
    permission: "blocked" | "read",
    icon: string,
    label: string,
    confirm?: { title: string; body: string },
  ) => `
    <form method="post" action="/settings/chats-bulk"${confirm ? ` data-confirm-title="${esc(confirm.title)}" data-confirm-body="${esc(confirm.body)}" data-confirm-label="${esc(label)}"` : ""}>
      <input type="hidden" name="scope" value="${scope}">
      <input type="hidden" name="permission" value="${permission}">
      <button class="btn ${permission === "blocked" ? "btn-danger-outline" : "btn-secondary"} btn-sm" type="submit">${icon}<span>${label}</span></button>
    </form>`;

  return `<section class="panel-card general-settings" aria-labelledby="general-settings-title">
    <button type="button" class="settings-close" data-settings-close aria-label="Fechar configurações" title="Fechar (Esc)">${BULK_CLOSE_ICON}</button>
    <div class="panel-card-head">
      <div>
        <h2 id="general-settings-title">Configurações gerais</h2>
        <p>Uma ação vale para todas as conversas. Envio nunca é liberado em massa.</p>
      </div>
      <span class="badge badge-navy">${ICONS.sliders}${input.summary.totalChats} conversas</span>
    </div>
    <div class="general-actions" role="group" aria-label="Aplicar a todas as conversas">
      ${action("all", "blocked", ICONS.lock, "Bloquear todos", {
        title: "Bloquear todas as conversas?",
        body: "Conversas e grupos ficam invisíveis ao agente e qualquer envio liberado é revogado. Você pode reabrir uma a uma depois.",
      })}
      ${action("all", "read", ICONS.eye, "Todos em só leitura", {
        title: "Deixar todas em só leitura?",
        body: "Todas as conversas ficam legíveis, mas o envio liberado por conversa é revogado. O agente não poderá responder nenhuma.",
      })}
      ${action("groups", "blocked", ICONS.users, "Bloquear grupos")}
      ${action("individuals", "read", ICONS.user, "Individuais em leitura")}
    </div>
    <ul class="mini-stats" aria-label="Resumo atual de permissões">
      <li><strong id="stat-read">${readableNow}</strong><span>com leitura</span></li>
      <li><strong id="stat-reply">${input.summary.replyChats}</strong><span>com envio</span></li>
      <li><strong id="stat-blocked">${input.summary.blockedChats}</strong><span>bloqueadas</span></li>
      <li><strong>${input.summary.groupChats}</strong><span>grupos</span></li>
    </ul>
    ${feedbackForm("panel", "settings", { tab: input.tab, noticeCode: input.noticeCode })}
    <section class="settings-account-danger" aria-labelledby="settings-account-title">
      <p class="settings-account-kicker">Zona de risco</p>
      <h3 id="settings-account-title">Conta e conexão</h3>
      <p class="settings-account-desc">Desconecta seu WhatsApp do Zapiro, revoga os agentes e apaga chats, mensagens e registros. Também apaga a configuração e o histórico do webhook de saída. Também apaga suas tags e o filtro de tags do webhook.</p>
      <form method="post" action="/wipe" data-confirm-title="Desconectar e apagar tudo agora?" data-confirm-body="Encerra a sessão no WhatsApp, remove a integração não oficial, revoga os agentes OAuth e apaga chats, mensagens e registros de envio, incluindo a configuração e o histórico do webhook de saída. Também apaga suas tags e o filtro de tags do webhook." data-confirm-label="Sim, desconectar e apagar tudo">
        <button class="btn btn-danger" type="submit">${ICONS.trash} Desconectar e apagar tudo</button>
      </form>
    </section>
  </section>`;
}

function chatCountsOf(chats: Array<ChatRow & { opaqueId: string }>): ChatListCounts {
  const counts: ChatListCounts = { all: 0, reply: 0, read: 0, blocked: 0 };
  for (const chat of chats) {
    counts.all += 1;
    if (chat.permission === "reply" || chat.permission === "read" || chat.permission === "blocked") {
      counts[chat.permission] += 1;
    }
  }
  return counts;
}

function chatSkeletonRows(count = 6): string {
  return Array.from({ length: count }, () => `
        <div class="chat-skeleton-item">
          <span class="skeleton-avatar"></span>
          <span class="skeleton-lines">
            <span class="skeleton-line skeleton-line-name"></span>
            <span class="skeleton-line skeleton-line-sub"></span>
          </span>
          <span class="skeleton-icon"></span>
        </div>`).join("");
}


const TAG_PANEL_TOOLTIP_TEXT =
  "Use tags para organizar contatos e grupos. Elas servem para filtrar conversas, buscar mensagens e escolher quais avisos enviar pelo webhook. Tags não mudam as permissões de acesso.";

const TAG_PLUS_ICON = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
const TAG_EDIT_ICON = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

function tagConversationsLabel(count: number): string {
  return `${count} ${count === 1 ? "conversa" : "conversas"}`;
}

function tagAssistantActivityText(activity: AssistantTagActivityRecord): string {
  const count = Math.max(0, Math.trunc(Number(activity.changed_count) || 0));
  const chats = tagConversationsLabel(count);
  switch (activity.action) {
    case "create":
      return "O assistente criou uma tag.";
    case "rename":
      return "O assistente renomeou uma tag.";
    case "recolor":
      return "O assistente alterou a cor de uma tag.";
    case "delete":
      return "O assistente excluiu uma tag.";
    case "assign":
      return `O assistente adicionou tags a ${chats}.`;
    case "remove":
      return `O assistente removeu tags de ${chats}.`;
    case "update_links":
      return `O assistente atualizou tags de ${chats}.`;
    default:
      return "O assistente alterou tags.";
  }
}

function renderTagChip(input: {
  name: string;
  color_key: TagStoredColorKey;
  color_hex: string | null;
  preview?: boolean;
}): string {
  const color = resolveTagColor(input.color_key, input.color_hex);
  const previewClass = input.preview ? " tag-chip-preview" : "";
  const previewAttr = input.preview ? " data-tag-preview-chip" : "";
  if (color.key === "custom") {
    return `<span class="tag-chip tag-chip-custom${previewClass}"${previewAttr} style="background:${esc(color.bg)};color:${esc(color.fg)}">${esc(input.name)}</span>`;
  }
  return `<span class="tag-chip tag-chip-${color.key}${previewClass}"${previewAttr}>${esc(input.name)}</span>`;
}

function tagFormColorState(raw: string | undefined): {
  paletteKey: TagColorKey | null;
  pickerHex: string;
  hexText: string;
  hiddenValue: string;
} {
  if (raw && isTagColorKey(raw)) {
    const entry = TAG_PALETTE[raw];
    return { paletteKey: raw, pickerHex: entry.bg, hexText: entry.bg, hiddenValue: raw };
  }
  if (raw && TAG_HEX_INPUT_RE.test(raw)) {
    const hex = raw.toUpperCase();
    return { paletteKey: null, pickerHex: hex, hexText: hex, hiddenValue: hex };
  }
  const entry = TAG_PALETTE.slate;
  return { paletteKey: "slate", pickerHex: entry.bg, hexText: entry.bg, hiddenValue: "slate" };
}

function renderTagColorPalette(scope: string, selected: TagColorKey | null): string {
  const options = TAG_PALETTE_LIST.map((entry) => `
    <label class="tag-color-option">
      <input type="radio" name="tag_palette_${scope}" value="${entry.key}"${selected === entry.key ? " checked" : ""} data-tag-palette>
      <span class="tag-color-swatch" style="background:${entry.bg};color:${entry.fg};" aria-hidden="true"></span>
      <span class="tag-color-name">${esc(entry.label)}</span>
    </label>`).join("");
  return `<fieldset class="tag-color-fieldset">
    <legend>Cor</legend>
    <div class="tag-color-grid" role="radiogroup" aria-label="Paleta de cores">${options}
    </div>
  </fieldset>`;
}

function renderTagForm(input: {
  mode: "create" | "edit";
  tab: "conversas" | "grupos";
  draft: ChatTagsPanelForm | null;
  visible: boolean;
}): string {
  const scope = input.mode;
  const draft = input.draft && input.draft.mode === input.mode ? input.draft : null;
  const name = draft?.name ?? "";
  const colorState = tagFormColorState(draft?.color);
  const title = input.mode === "create" ? "Nova tag" : "Editar tag";
  const action = input.mode === "create" ? "/settings/tags" : "/settings/tags/update";
  const tagId = input.mode === "edit" ? draft?.tagId ?? "" : "";
  const previewName = name.trim() || "Prévia da tag";
  const previewChip = colorState.paletteKey
    ? renderTagChip({ name: previewName, color_key: colorState.paletteKey, color_hex: null, preview: true })
    : renderTagChip({ name: previewName, color_key: "custom", color_hex: colorState.hiddenValue, preview: true });
  return `<div class="tag-form-sheet${input.visible ? " is-open" : ""}" id="tag-${scope}-form-panel" data-tag-form-panel="${scope}"${input.visible ? "" : " hidden"}>
    <form class="tag-form" method="post" action="${action}" data-tag-form="${scope}" novalidate>
      <input type="hidden" name="tab" value="${input.tab}">
      ${input.mode === "edit" ? `<input type="hidden" name="tag_id" value="${esc(tagId)}" data-tag-form-tag-id>` : ""}
      <div class="tag-form-head">
        <h3>${title}</h3>
        <button type="button" class="tag-form-close" data-tag-form-close aria-label="Fechar formulário" title="Fechar">${ICONS.x}</button>
      </div>
      <div class="field">
        <label for="tag-${scope}-name">Nome da tag</label>
        <input id="tag-${scope}-name" name="name" type="text" maxlength="32" required autocomplete="off" value="${esc(name)}" data-tag-name-input>
      </div>
      ${renderTagColorPalette(scope, colorState.paletteKey)}
      <div class="tag-custom-color">
        <span class="tag-custom-color-title">Outra cor</span>
        <div class="tag-custom-color-row">
          <input id="tag-${scope}-custom-picker" type="color" value="${esc(colorState.pickerHex)}" aria-label="Outra cor" data-tag-color-picker>
          <label class="sr-only" for="tag-${scope}-custom-hex">Outra cor em hexadecimal</label>
          <input id="tag-${scope}-custom-hex" type="text" value="${esc(colorState.hexText)}" maxlength="7" placeholder="#RRGGBB" pattern="^#[0-9a-fA-F]{6}$" autocomplete="off" spellcheck="false" data-tag-color-hex>
        </div>
      </div>
      <input type="hidden" name="color" value="${esc(colorState.hiddenValue)}" data-tag-color-value>
      <div class="tag-preview-row">
        <span class="small muted">Prévia</span>
        <span class="tag-preview-chip-wrap">${previewChip}</span>
      </div>
      <div class="tag-form-actions">
        <button class="btn btn-primary" type="submit">Salvar tag</button>
        <button class="btn btn-secondary" type="button" data-tag-form-close>Cancelar</button>
      </div>
    </form>
  </div>`;
}

function renderChatTagsSection(input: {
  tab: "conversas" | "grupos";
  data?: ChatTagsPanelData;
}): string {
  const data: ChatTagsPanelData = input.data ?? { tags: [], assistantEnabled: true, activity: null };
  const notice = noticeMessage(data.noticeCode);
  const loadError = data.loadError === true;
  const hasError = Boolean(data.error) || loadError;
  const form = data.form ?? null;
  const detailsOpen = Boolean(hasError || notice || form);
  const noticeHtml = hasError && !loadError
    ? `<div class="callout callout-danger inline-notice" role="alert" data-inline-notice>${ICONS.alert}<div>${esc(data.error ?? "")}${data.errorLinkHref ? ` <a href="${esc(data.errorLinkHref)}">${esc(data.errorLinkLabel ?? "Abrir seção")}</a>` : ""}</div></div>`
    : !loadError && notice ? inlineNoticeHtml(notice) : "";

  const tagsHtml = loadError
    ? `<div class="callout callout-danger inline-notice" role="alert" data-tag-load-error>${ICONS.alert}<div>${esc(data.error ?? TAG_ERROR_INTERNAL)}</div></div>`
    : data.tags.length > 0
    ? `<ul class="tag-list" aria-label="Tags da conta">${data.tags.map((tag) => {
        const clientName = tag.created_by_client_name?.trim() ?? "";
        const origin = tag.created_by === "assistant"
          ? `<span class="tag-origin">Criada pelo assistente ${renderInfoTooltip({
              id: `tag-origin-${tag.id}`,
              label: "Origem da tag",
              content: clientName
                ? `Criada pelo assistente no cliente OAuth <strong>${esc(clientName)}</strong>.`
                : "Criada pelo assistente.",
            })}</span>`
          : tag.updated_by === "assistant"
            ? `<span class="tag-origin">Última alteração pelo assistente</span>`
            : "";
        const editColor = tag.color_key === "custom" ? tag.color_hex ?? "" : tag.color_key;
        const editButton = renderActionTooltip({
          id: `tag-edit-tooltip-${tag.id}`,
          label: "Editar tag",
          buttonClass: "btn btn-secondary btn-sm",
          icon: TAG_EDIT_ICON,
          buttonType: "button",
          buttonAttributes: `data-tag-edit data-tag-id="${esc(tag.id)}" data-tag-name="${esc(tag.name)}" data-tag-color="${esc(editColor)}"`,
        });
        const confirmBody = `A tag e seus vínculos com ${tag.chat_count} conversa(s) serão removidos. As conversas e mensagens não serão apagadas.`;
        const deleteButton = renderActionTooltip({
          id: `tag-delete-tooltip-${tag.id}`,
          label: "Excluir tag",
          buttonClass: "btn btn-danger btn-sm",
          icon: ICONS.trash,
          formAttributes: `method="post" action="/settings/tags/delete" data-confirm-title="Excluir esta tag?" data-confirm-body="${esc(confirmBody)}" data-confirm-label="Excluir tag"`,
          hiddenInput: `<input type="hidden" name="tag_id" value="${esc(tag.id)}"><input type="hidden" name="tab" value="${input.tab}">`,
        });
        return `<li class="tag-item" data-tag-id="${esc(tag.id)}" data-tag-webhook="${tag.used_in_webhook ? "1" : "0"}">
          <div class="tag-item-main">
            ${renderTagChip({ name: tag.name, color_key: tag.color_key, color_hex: tag.color_hex })}
            <span class="tag-item-meta">
              <span class="tag-count">${esc(tagConversationsLabel(tag.chat_count))}</span>
              ${origin}
            </span>
          </div>
          <div class="tag-item-actions">
            ${editButton}
            ${deleteButton}
          </div>
        </li>`;
      }).join("")}</ul>`
    : `<p class="tag-empty-state">Você ainda não tem tags. Crie uma para organizar suas conversas.</p>`;

  const newButton = renderActionTooltip({
    id: "tag-new-tooltip",
    label: "Nova tag",
    buttonClass: "btn btn-secondary btn-sm",
    icon: TAG_PLUS_ICON,
    buttonType: "button",
    buttonAttributes: "data-tag-new",
  });
  const activityHtml = data.activity
    ? `<p class="tag-assistant-activity small muted" data-tag-assistant-activity>${esc(tagAssistantActivityText(data.activity))}</p>`
    : "";

  return `<section class="panel-card tag-panel" id="chat-tags" aria-labelledby="chat-tags-title">
    <details class="tag-panel-details"${detailsOpen ? " open" : ""}>
      <summary class="tag-panel-summary">
        <span class="tag-panel-title" id="chat-tags-title">Gerenciar tags</span>
        <span class="tag-panel-summary-hint">Criar, editar e excluir</span>
      </summary>
      <div class="tag-panel-body">
        ${noticeHtml}
        <div class="tag-panel-toolbar">
          <p class="small muted">As mesmas tags valem para Contatos e Grupos.</p>
          ${newButton}
        </div>
        ${renderTagForm({ mode: "create", tab: input.tab, draft: form?.mode === "create" ? form : null, visible: form?.mode === "create" })}
        ${renderTagForm({ mode: "edit", tab: input.tab, draft: form?.mode === "edit" ? form : null, visible: form?.mode === "edit" })}
        ${tagsHtml}
        <form class="tag-assistant-form" method="post" action="/settings/tags/assistant">
          <input type="hidden" name="tab" value="${input.tab}">
          <label for="tag-assistant-enabled">Permitir que assistentes gerenciem tags</label>
          <div class="tag-assistant-controls">
            <select id="tag-assistant-enabled" name="assistant_tags_enabled"${loadError ? " disabled" : ""}>
              <option value="enabled"${!loadError && data.assistantEnabled ? " selected" : ""}>Ativado</option>
              <option value="disabled"${!loadError && !data.assistantEnabled ? " selected" : ""}>Desativado</option>
            </select>
            <button class="btn btn-secondary btn-sm" type="submit"${loadError ? " disabled" : ""}>Salvar opção</button>
          </div>
          <p class="small muted">Quando desativado, o assistente continua lendo as tags, mas não pode criar, editar, remover ou atribuir tags.</p>
          ${activityHtml}
        </form>
      </div>
    </details>
    <div class="tag-panel-info">
      ${renderInfoTooltip({
        id: "chat-tags-info-tooltip",
        label: "Entenda para que servem as tags",
        content: esc(TAG_PANEL_TOOLTIP_TEXT),
      })}
    </div>
  </section>`;
}

function renderTagFilterBar(data?: ChatTagsPanelData): string {
  const tags = data?.tags ?? [];
  if (tags.length === 0) return "";
  const chips = tags.map((tag) => {
    const chip = renderTagChip({ name: tag.name, color_key: tag.color_key, color_hex: tag.color_hex });
    return `<button type="button" class="tag-filter-chip" data-tag-filter-id="${esc(tag.id)}" aria-pressed="false">${chip}</button>`;
  }).join("");
  return `<div class="tag-filter-bar" data-tag-filter-bar>
        <div class="tag-filter-head">
          <span class="tag-filter-title">Filtrar por tags</span>
          <button type="button" class="tag-filter-clear" data-tag-filter-clear disabled>Limpar filtro</button>
        </div>
        <div class="tag-filter-chips" role="group" aria-label="Filtrar por tags">${chips}</div>
        <div class="tag-filter-match" role="group" aria-label="Como combinar as tags">
          <button type="button" class="tag-filter-match-btn is-active" data-tag-match="any" aria-pressed="true">Qualquer tag</button>
          <button type="button" class="tag-filter-match-btn" data-tag-match="all" aria-pressed="false">Todas as tags</button>
        </div>
        <p class="tag-filter-status small" data-tag-filter-status role="status" aria-live="polite"></p>
      </div>`;
}

function renderBulkTagsSheet(data?: ChatTagsPanelData): string {
  const tags = data?.tags ?? [];
  const rows = tags.length > 0
    ? tags.map((tag) => `<div class="bulk-tags-row" data-bulk-tag-row data-tag-id="${esc(tag.id)}" data-tag-name="${esc(tag.name)}" data-tag-color-key="${esc(tag.color_key)}" data-tag-color-hex="${esc(tag.color_hex ?? "")}" data-tag-created-by="${esc(tag.created_by)}">
            <div class="bulk-tags-row-head">
              ${renderTagChip({ name: tag.name, color_key: tag.color_key, color_hex: tag.color_hex })}
              <span class="bulk-tags-state small muted" data-bulk-tag-state></span>
            </div>
            <span class="bulk-tags-assistant small muted" data-bulk-tag-assistant hidden>Vínculo criado pelo assistente</span>
            <div class="bulk-tag-modes" role="group" aria-label="Ação para ${esc(tag.name)}">
              <button type="button" class="bulk-tag-mode is-active" data-bulk-tag-mode="keep" aria-pressed="true">Manter</button>
              <button type="button" class="bulk-tag-mode" data-bulk-tag-mode="add" aria-pressed="false">Adicionar</button>
              <button type="button" class="bulk-tag-mode" data-bulk-tag-mode="remove" aria-pressed="false">Remover</button>
            </div>
          </div>`).join("")
    : `<p class="tag-empty-state">Você ainda não tem tags. Crie uma para organizar suas conversas.</p>`;
  return `<div class="bulk-tags-sheet" id="bulk-tags-sheet" data-bulk-tags-sheet role="dialog" aria-modal="true" aria-labelledby="bulk-tags-title" hidden>
      <div class="bulk-tags-sheet-body">
        <div class="tag-form-head">
          <h3 id="bulk-tags-title">Tags das conversas selecionadas</h3>
          <button type="button" class="tag-form-close" data-bulk-tags-close aria-label="Fechar tags" title="Fechar">${ICONS.x}</button>
        </div>
        <p class="bulk-tags-summary small muted" data-bulk-tags-summary></p>
        <div class="callout callout-warn bulk-tags-too-many" data-bulk-tags-too-many role="alert" hidden>Envie no máximo 50 conversas por vez.</div>
        <div class="callout callout-ok bulk-tags-status" data-bulk-tags-status role="status" aria-live="polite" hidden></div>
        <div class="callout callout-danger bulk-tags-error" data-bulk-tags-error role="alert" hidden></div>
        <div class="bulk-tags-list" data-bulk-tags-list>${rows}</div>
        <div class="bulk-tags-actions">
          <button type="button" class="btn btn-primary btn-sm" data-bulk-tags-apply>Aplicar</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk-tags-new>Criar tag</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk-tags-close>Cancelar</button>
        </div>
      </div>
    </div>`;
}

function renderChatsTab(input: {
  scope: "conversas" | "grupos";
  mode: PermissionMode;
  retention: number;
  chats?: Array<ChatRow & { opaqueId: string; tags?: ChatPageTag[] }>;
  chatPage?: ChatPageResult;
  summary: PrivacySummary;
  selectedJid: string | null;
  justConnected?: boolean;
  chatTags?: ChatTagsPanelData;
}): string {
  const isGroups = input.scope === "grupos";
  const listNoun = isGroups ? "grupos" : "contatos";
  const allChats = input.chats ?? [];
  const scoped = input.chatPage ? input.chatPage.items : allChats.filter((chat) => (isGroups ? chat.is_group : !chat.is_group));
  const selected = input.selectedJid
    ? scoped.find((chat) => chat.jid === input.selectedJid) ?? null
    : null;
  const counts = input.chatPage?.counts ?? chatCountsOf(scoped);
  const total = input.chatPage?.total ?? scoped.length;
  const hasMore = input.chatPage?.hasMore ?? false;
  const nextOffset = input.chatPage?.nextOffset ?? scoped.length;
  const justConnected = Boolean(input.justConnected);

  const listHtml = scoped.length > 0
    ? scoped.map((chat) => renderChatListItem(chat, input.mode, selected?.jid === chat.jid)).join("")
    : `<li class="empty-state">
        ${isGroups ? ICONS.users : ICONS.chat}
        <strong>${isGroups ? "Nenhum grupo sincronizado" : "Nenhum contato sincronizado"}</strong>
        <span class="small">${isGroups ? "Importando seus grupos — eles aparecem aqui em instantes." : "Importando suas conversas — elas aparecem aqui em instantes."}</span>
      </li>`;

  return `<div class="wa-shell" data-panel-mode="${esc(input.mode)}" data-panel-scope="${input.scope}" data-panel-total="${total}" data-panel-has-more="${hasMore ? "true" : "false"}" data-panel-next-offset="${nextOffset}" data-panel-page-size="40">
    <aside class="wa-sidebar" aria-label="${isGroups ? "Lista de grupos" : "Lista de contatos"}">
      <div class="bulk-bar" id="bulk-bar" role="toolbar" aria-label="${isGroups ? "Ações para os grupos selecionados" : "Ações para os contatos selecionados"}" hidden>
        <button type="button" class="bulk-icon-btn" data-bulk-clear aria-label="Cancelar seleção" title="Cancelar seleção (Esc)">${BULK_CLOSE_ICON}</button>
        <span class="bulk-count" id="bulk-count" aria-live="polite" aria-label="0 selecionados">0</span>
        <button type="button" class="bulk-icon-btn" data-bulk-visible aria-label="Selecionar visíveis" title="Selecionar visíveis" aria-pressed="false">${ICONS.listChecks}</button>
        <span class="bulk-spacer" aria-hidden="true"></span>
        <button type="button" class="bulk-icon-btn bulk-tags-btn" data-bulk-tags aria-label="Tags" title="Tags das conversas selecionadas">${BULK_TAGS_ICON}<span class="bulk-action-label">Tags</span></button>
        <button type="button" class="bulk-icon-btn bulk-action-block" data-bulk-action="blocked" aria-label="Bloquear" title="Bloquear o acesso do agente">${ICONS.ban}<span class="bulk-action-label">Bloquear</span></button>
        <button type="button" class="bulk-icon-btn bulk-action-read" data-bulk-action="read" aria-label="Só ler (só leitura)" title="Só leitura">${ICONS.eye}<span class="bulk-action-label">Só ler</span></button>
        <button type="button" class="bulk-icon-btn bulk-action-reply" data-bulk-action="reply" aria-label="Ler e enviar" title="Ler e enviar (liberar envio)">${ICONS.send}<span class="bulk-action-label">Enviar</span></button>
      </div>
      <div class="chat-select-help" data-dismissible="permissionsIntro">
        <button type="button" class="notice-close" data-dismiss-notice="permissionsIntro" aria-label="Fechar aviso" title="Fechar aviso"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
        <p class="chat-defaults-note">Conversas e grupos começam em só leitura; você pode bloquear ou liberar o envio quando quiser.</p>
        <ul class="perm-legend" aria-label="Legenda das permissões">
          <li class="perm-legend-item"><span class="perm-icon perm-icon-reply" aria-hidden="true">${ICONS.send}</span>Com envio</li>
          <li class="perm-legend-item"><span class="perm-icon perm-icon-read" aria-hidden="true">${ICONS.eye}</span>Só leitura</li>
          <li class="perm-legend-item"><span class="perm-icon perm-icon-blocked" aria-hidden="true">${ICONS.ban}</span>Bloqueado</li>
        </ul>
        <p class="chat-selection-action-hint" id="chat-selection-action-hint" hidden>Escolha a permissão nos 3 botões acima.</p>
        ${scoped.length > 0 ? `<p class="chat-select-hint">${isGroups ? "Toque em um ou mais grupos para mudar a permissão do agente." : "Toque em um ou mais contatos para mudar a permissão do agente."}</p>` : ""}
      </div>
      <div class="chat-sync-banner${justConnected ? "" : " hidden"}" id="chat-sync-banner" role="status" aria-live="polite"${justConnected ? "" : " hidden"}>
        <span class="chat-sync-spinner" aria-hidden="true"></span>
        <span id="chat-sync-banner-text">${justConnected ? "WhatsApp conectado — sincronizando seus contatos e grupos. A lista atualiza sozinha em instantes." : "Sincronizando contatos e grupos…"}</span>
      </div>
      <div class="next-step-banner-wrap" data-dismissible="connectAssistantCta">
        <a class="next-step-banner" href="/?tab=agentes">
          <span>Tudo certo com as permissões?</span>
          <strong>Conectar assistente <span aria-hidden="true">→</span></strong>
        </a>
        <button type="button" class="notice-close" data-dismiss-notice="connectAssistantCta" aria-label="Fechar aviso" title="Fechar aviso"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
      <div class="wa-sidebar-head">
        <label class="sr-only" for="chat-search">Buscar ${isGroups ? "grupo" : "contato"}</label>
        <div class="wa-search-row">
          <div class="search-box">
            ${ICONS.search}
            <input id="chat-search" type="search" placeholder="Buscar…" autocomplete="off" aria-describedby="chat-results-status">
          </div>
          <button type="button" class="chat-refresh-btn" id="chat-refresh-btn" data-chat-refresh aria-label="Atualizar lista" title="Atualizar lista">${ICONS.refresh}</button>
        </div>
        <div class="filter-chips" role="group" aria-label="Filtrar por permissão">
          <button type="button" class="chip is-active" data-filter="all" aria-pressed="true">Todos (${counts.all})</button>
          <button type="button" class="chip" data-filter="reply" aria-pressed="false">Com envio</button>
          <button type="button" class="chip" data-filter="read" aria-pressed="false">Só leitura</button>
          <button type="button" class="chip" data-filter="blocked" aria-pressed="false">Bloqueados</button>
        </div>
        <span class="chat-sync-indicator" id="chat-sync-indicator" role="status" aria-live="polite" hidden>Sincronizando ${listNoun}…</span>
        <p class="sr-only" id="chat-results-status" role="status" aria-live="polite"></p>
      </div>
      ${renderTagFilterBar(input.chatTags)}
      ${renderChatTagsSection({ tab: input.scope, data: input.chatTags })}
      <div class="chat-skeleton-list" id="chat-skeleton" hidden aria-hidden="true">${chatSkeletonRows()}
      </div>
      <ul class="chat-list" id="chat-list" aria-label="${isGroups ? "Grupos" : "Contatos"}">
        ${listHtml}
      </ul>
      <div class="chat-list-footer" id="chat-list-footer">
        <span class="chat-list-progress" id="chat-list-progress">Mostrando ${scoped.length} de ${total} ${listNoun}</span>
        <button type="button" class="btn btn-secondary btn-sm chat-load-more" id="chat-load-more"${hasMore ? "" : " hidden"}>Carregar mais</button>
      </div>
    </aside>
  </div>
  ${renderBulkTagsSheet(input.chatTags)}`;
}

function connectedAgentsLabel(count: number): string {
  if (count <= 0) return "Nenhum conectado";
  return count === 1 ? "1 conectado" : `${count} conectados`;
}

function renderAgentsTab(input: {
  config: AppConfig;
  agents: ActiveAgentRow[];
  summary: PrivacySummary;
}): string {
  const mcpUrl = mcpResourceUrl(input.config);
  const connectionPrompt = `Conecte o Zapiro em ${mcpUrl}, com o nome "Zapiro", para acessar meu WhatsApp. Depois de conectar, me mostre alguns exemplos práticos do que você pode fazer com as minhas conversas autorizadas.`;
  const agentRows = input.agents.length > 0
    ? input.agents.map((agent) => `
      <div class="agent-row">
        <div class="agent-info">
          <strong>${esc(agent.client_name || "Assistente de IA")}</strong>
          <span class="agent-meta">ID: <code>${esc(agent.client_id.slice(0, 12))}…</code> · Escopos: ${esc(agent.scope)}</span>
          <span class="agent-meta">Expira em: ${esc(formatDateTime(agent.refresh_expires_at || agent.expires_at))}</span>
        </div>
        <form method="post" action="/agents/revoke" data-confirm-title="Revogar acesso deste agente?" data-confirm-body="O agente ${esc(agent.client_name || "de IA")} perderá o acesso imediatamente. Seu WhatsApp continuará conectado." data-confirm-label="Revogar acesso">
          <input type="hidden" name="client_id" value="${esc(agent.client_id)}">
          <button class="btn btn-danger-outline btn-sm" type="submit">${ICONS.x} Revogar acesso</button>
        </form>
      </div>`).join("")
    : `<div class="empty-state">
        ${ICONS.bot}
        <strong>Nenhum agente conectado ainda</strong>
        <span class="small">Copie o prompt acima e cole no seu assistente. Ele mostra exemplos do que pode fazer com as suas conversas liberadas.</span>
      </div>`;

  return `<div class="panel-stack">
    <section class="panel-card">
      <div class="panel-card-head">
        <div>
          <h2>Conectar um assistente de IA ao Zapiro</h2>
          <p>Sem senha e sem chave de acesso. Você autoriza o assistente com login seguro.</p>
        </div>
        <span class="badge badge-navy">${connectedAgentsLabel(input.summary.activeAgentsCount)}</span>
      </div>
      <div class="connect-prompt">
        <p class="connect-prompt-text">${esc(connectionPrompt)}</p>
        <div class="connect-prompt-actions">
          <button type="button" class="btn btn-primary connect-prompt-btn" data-copy="${esc(connectionPrompt)}">${ICONS.copy} Copiar prompt</button>
        </div>
        <div class="connect-guide">
          <strong class="connect-guide-title">Como conectar</strong>
          <ol>
            <li>Cole o prompt na conversa do seu assistente: <strong>Grok Bot (SpaceX.ai)</strong>, <strong>Dots (OpenAI)</strong>, <strong>Duet (Anthropic)</strong>, <strong>Muse (Meta)</strong> ou outro assistente compatível.</li>
            <li>Se ele não adicionar o conector automaticamente pelo chat, copie o endereço abaixo e adicione nas configurações de conectores do assistente com o nome "Zapiro".</li>
            <li>Autorize o acesso com sua conta Zapiro quando o assistente pedir.</li>
          </ol>
        </div>
        <div class="mcp-address-row">
          <span class="mcp-address-label">Prefere copiar o endereço de conexão?</span>
          <code id="mcp-url-value">${esc(mcpUrl)}</code>
          <button type="button" class="btn btn-secondary btn-sm mcp-address-copy" data-copy="${esc(mcpUrl)}">${ICONS.copy} Copiar endereço</button>
        </div>
      </div>
      <div class="grid-3">
        <div class="stat-card">
          <span class="stat-label">Passo 1</span>
          <strong style="font-size:0.93rem;">Copie o prompt e cole no assistente</strong>
          <span class="stat-hint">No Grok Bot (SpaceX.ai), Dots (OpenAI), Duet (Anthropic), Muse (Meta) ou outro assistente compatível.</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Passo 2</span>
          <strong style="font-size:0.93rem;">Autorize o acesso</strong>
          <span class="stat-hint">Entre com sua conta e confirme as permissões.</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Passo 3</span>
          <strong style="font-size:0.93rem;">Veja exemplos e peça</strong>
          <span class="stat-hint">O assistente sugere o que pode fazer com as conversas que você liberou.</span>
        </div>
      </div>
    </section>

    <section class="panel-card">
      <div class="panel-card-head">
        <div>
          <h2>Agentes autorizados na sua conta</h2>
          <p>Revogue qualquer conexão imediatamente, sem precisar desconectar seu WhatsApp.</p>
        </div>
      </div>
      <div class="stack-sm">${agentRows}</div>
    </section>

    <div class="callout callout-info">
      ${ICONS.lock}
      <div>
        <strong>O assistente não consegue mudar suas permissões</strong>
        O Zapiro oferece ao assistente exatamente 12 ações: listar tags, gerenciar tags, atribuir ou remover tags de conversas e grupos, listar conversas, ler, buscar, sincronizar histórico, ver ou transcrever mídia, enviar mensagens, enviar imagens ou PDF, preparar link para enviar arquivo e enviar feedback. Tags nunca mudam permissões, e permissões só podem ser alteradas aqui neste painel autenticado.
      </div>
    </div>
  </div>`;
}

function renderInfoTooltip(input: { id: string; label: string; content: string }): string {
  return `<div class="sync-history-info" data-sync-history-tooltip>
          <button type="button" class="sync-history-info-trigger" data-sync-history-tooltip-trigger aria-label="${esc(input.label)}" aria-expanded="false" aria-controls="${esc(input.id)}" aria-describedby="${esc(input.id)}">${ICONS.info}</button>
          <div class="conn-popover sync-history-tooltip" id="${esc(input.id)}" role="tooltip" data-sync-history-tooltip-panel hidden>${input.content}</div>
        </div>`;
}

function renderActionTooltip(input: {
  id: string;
  label: string;
  buttonClass: string;
  icon: string;
  formAttributes?: string;
  formId?: string;
  formAction?: string;
  hiddenInput?: string;
  buttonType?: "submit" | "button";
  buttonAttributes?: string;
}): string {
  const formAttrs = input.formId
    ? ` form="${esc(input.formId)}" formaction="${esc(input.formAction ?? "")}" formmethod="post"`
    : "";
  const buttonType = input.buttonType ?? "submit";
  const buttonAttributes = input.buttonAttributes ? ` ${input.buttonAttributes}` : "";
  const button = `<button class="${input.buttonClass} outbound-webhook-icon-btn" type="${buttonType}"${formAttrs}${buttonAttributes} data-sync-history-tooltip-action-trigger aria-label="${esc(input.label)}" aria-describedby="${esc(input.id)}">${input.icon}</button>`;
  const inner = input.formAttributes
    ? `<form ${input.formAttributes}>${input.hiddenInput ?? ""}${button}</form>`
    : button;
  return `<div class="outbound-webhook-action-tooltip" data-sync-history-tooltip>
          ${inner}
          <div class="conn-popover sync-history-tooltip" id="${esc(input.id)}" role="tooltip" data-sync-history-tooltip-panel hidden>${esc(input.label)}</div>
        </div>`;
}

function renderMediaPrivacyText(config: AppConfig): string {
  const base =
    "Imagens, vídeos, áudios, documentos e figurinhas não ficam guardados. O assistente só baixa quando pede para ver ou transcrever, e apenas de conversas liberadas. O arquivo é processado só em memória temporária e descartado logo depois.";
  if (localTranscriptionEnabled(config)) {
    if (isTinyAsrTranscriptionUrl(config.transcribeUrl)) {
      return `${base} A transcrição roda no próprio servidor do Zapiro (TinyASR local), sem serviço externo e sem detecção automática de idioma. O motor TinyASR e seus modelos são Apache 2.0 (treinados principalmente com YODAS v3, CC BY 3.0; detecção de voz Silero VAD, MIT).`;
    }
    return `${base} A transcrição roda no próprio servidor do Zapiro (Whisper local), sem serviço externo.`;
  }
  if (config.transcribeUrl) {
    return `${base} A transcrição usa um serviço configurado pelo operador (externo): apenas o áudio solicitado pelo assistente é enviado para transcrição e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  if (config.transcribeProvider === "deepgram") {
    return `${base} A transcrição é feita pelo Deepgram (serviço externo): apenas o áudio solicitado pelo assistente é enviado para transcrição em pt-BR e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  if (config.transcribeProvider === "openai") {
    return `${base} A transcrição é feita pela OpenAI / Whisper (serviço externo): apenas o áudio solicitado pelo assistente é enviado para transcrição em português e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  return `${base} A transcrição não está ativa neste servidor e nenhum áudio é enviado a terceiros.`;
}

function renderMediaPrivacySummary(config: AppConfig): string {
  if (localTranscriptionEnabled(config)) {
    return "Sem guardar mídias. Transcrição local no Zapiro.";
  }
  if (config.transcribeUrl) {
    return "Sem guardar mídias. Transcrição: serviço externo.";
  }
  if (config.transcribeProvider === "deepgram") {
    return "Sem guardar mídias. Transcrição: Deepgram (externa).";
  }
  if (config.transcribeProvider === "openai") {
    return "Sem guardar mídias. Transcrição: OpenAI (externa).";
  }
  return "Sem guardar mídias. Transcrição desativada.";
}

function renderOutboundWebhookSection(
  data: OutboundWebhookPanelData,
  notice: { kind: "ok" | "warn" | "info"; text: string } | null = null,
): string {
  const configured = data.configured;
  const draftUrl = data.draftUrl ?? data.url;
  const scope = data.draftChatScope ?? data.chatScope;
  const rawChatKind = data.draftChatKind ?? data.chatKind ?? "all";
  const chatKind = rawChatKind === "contacts" || rawChatKind === "groups" ? rawChatKind : "all";
  const mentionsOnly = data.draftMentionsOnly ?? data.mentionsOnly;
  const selectedTagIds = new Set(data.draftTagIds ?? data.tagIds ?? []);
  const includeTagNames = data.draftIncludeTagNames ?? data.includeTagNames ?? false;
  const allowAssistantTagChanges = data.draftAllowAssistantTagChanges ?? data.allowAssistantTagChanges ?? false;
  const tagOptions = data.tagOptions ?? [];
  const tagOptionsError = data.tagOptionsError ?? null;
  const autoDisabled = data.disabledReason === "consecutive_failures";
  const statusBadge = !configured
    ? ""
    : `<span class="badge ${data.enabled ? "badge-read" : "badge-blocked"}">${data.enabled ? "Ativado" : "Desativado"}</span>`;
  const lastDelivery = data.lastDeliveryAt
    ? `<p class="small"><strong>Última entrega:</strong> ${esc(formatDateTime(data.lastDeliveryAt))} · ${data.lastDeliveryOk ? "Sucesso" : "Falha"} · HTTP ${data.lastHttpStatus ?? "—"}</p>
       ${data.lastError ? `<p class="small muted"><strong>Resumo do erro:</strong> ${esc(data.lastError)}</p>` : ""}`
    : `<p class="small muted">Nenhuma entrega registrada ainda.</p>`;
  const copySecretButton = `<div class="outbound-webhook-action-tooltip outbound-webhook-copy-tooltip" data-sync-history-tooltip>
          <button class="btn btn-secondary btn-sm outbound-webhook-copy-btn" type="button" data-outbound-copy data-sync-history-tooltip-action-trigger aria-label="Copiar segredo" aria-describedby="outbound-webhook-copy-tooltip">
            <span class="outbound-webhook-copy-icon" data-outbound-copy-icon>${ICONS.copy}</span>
            <span class="outbound-webhook-copy-label" data-outbound-copy-label hidden></span>
          </button>
          <div class="conn-popover sync-history-tooltip" id="outbound-webhook-copy-tooltip" role="tooltip" data-sync-history-tooltip-panel hidden>Copiar segredo</div>
        </div>`;
  const revealed = data.revealedSecret
    ? `<div class="callout callout-ok outbound-webhook-secret-callout" role="group" aria-label="Segredo do webhook">
        <div class="outbound-webhook-secret-body">
          <strong>Segredo do webhook</strong>
          <p>Copie agora: este segredo aparece só uma vez e não será mostrado novamente.</p>
          <div class="outbound-webhook-secret-row">
            <code data-outbound-secret>${esc(data.revealedSecret)}</code>
            ${copySecretButton}
          </div>
          <noscript><p class="small muted">Selecione o segredo e copie.</p></noscript>
          <p class="small outbound-webhook-copy-error" data-outbound-copy-error hidden></p>
          <span class="sr-only" role="status" aria-live="polite" data-outbound-copy-status></span>
        </div>
      </div>`
    : "";
  const error = data.error
    ? `<div class="callout callout-danger outbound-webhook-error" role="alert">${ICONS.alert}<div>${esc(data.error)}</div></div>`
    : "";
  const autoDisabledNotice = autoDisabled
    ? `<div class="callout callout-warn" role="alert">
        <div>
          <strong>O webhook foi desativado automaticamente após 10 falhas seguidas.</strong>
          <p>Reative para voltar a receber avisos. A contagem de falhas consecutivas será zerada.</p>
          ${renderActionTooltip({
            id: "outbound-webhook-reactivate-tooltip",
            label: "Reativar webhook",
            buttonClass: "btn btn-secondary btn-sm",
            icon: ICONS.refresh,
            formAttributes: 'id="outbound-webhook-reactivate-form" method="post" action="/settings/outbound-webhook/reactivate"',
            formId: "outbound-webhook-reactivate-form",
            formAction: "/settings/outbound-webhook/reactivate",
          })}
        </div>
      </div>`
    : "";
  const enabledLabel = data.enabled ? "Desativar webhook" : "Ativar webhook";
  const actions = configured
    ? `<div class="outbound-webhook-actions">
        ${renderActionTooltip({
          id: "outbound-webhook-enabled-tooltip",
          label: enabledLabel,
          buttonClass: "btn btn-secondary btn-sm",
          icon: data.enabled ? ICONS.eyeOff : ICONS.check,
          formAttributes: 'id="outbound-webhook-enabled-form" method="post" action="/settings/outbound-webhook/enabled"',
          formId: "outbound-webhook-enabled-form",
          formAction: "/settings/outbound-webhook/enabled",
          hiddenInput: `<input type="hidden" name="enabled" value="${data.enabled ? "0" : "1"}">`,
        })}
        ${renderActionTooltip({
          id: "outbound-webhook-test-tooltip",
          label: "Enviar evento de teste",
          buttonClass: "btn btn-secondary btn-sm",
          icon: ICONS.send,
          formAttributes: 'id="outbound-webhook-test-form" method="post" action="/settings/outbound-webhook/test"',
          formId: "outbound-webhook-test-form",
          formAction: "/settings/outbound-webhook/test",
        })}
        ${renderActionTooltip({
          id: "outbound-webhook-rotate-tooltip",
          label: "Rotacionar segredo",
          buttonClass: "btn btn-secondary btn-sm",
          icon: ICONS.rotate,
          formAttributes: 'id="outbound-webhook-rotate-form" method="post" action="/settings/outbound-webhook/rotate" data-confirm-title="Rotacionar segredo do webhook?" data-confirm-body="O segredo anterior deixa de valer imediatamente. O novo segredo será exibido uma única vez." data-confirm-label="Rotacionar segredo"',
          formId: "outbound-webhook-rotate-form",
          formAction: "/settings/outbound-webhook/rotate",
        })}
        ${renderActionTooltip({
          id: "outbound-webhook-delete-tooltip",
          label: "Remover webhook",
          buttonClass: "btn btn-danger btn-sm",
          icon: ICONS.trash,
          formAttributes: 'id="outbound-webhook-delete-form" method="post" action="/settings/outbound-webhook/delete" data-confirm-title="Remover webhook de saída?" data-confirm-body="Remove a URL, o segredo e o histórico de entregas do webhook de saída. Você pode configurar outro depois." data-confirm-label="Remover webhook"',
          formId: "outbound-webhook-delete-form",
          formAction: "/settings/outbound-webhook/delete",
        })}
      </div>`
    : "";
  const secretPreview = configured
    ? `<p class="small muted">Segredo atual: <code>${esc(data.maskedSecret ?? "whsec_…")}</code> — só os 4 últimos caracteres ficam visíveis.</p>`
    : "";
  return `<section class="panel-card outbound-webhook-section" id="outbound-webhook" aria-labelledby="outbound-webhook-title">
    <div class="panel-card-head">
      <div>
        <h2 id="outbound-webhook-title">Webhook de saída</h2>
        <div class="privacy-info-row">
          <p>Avisa sua URL em contato ou grupo liberado, sem enviar o conteúdo.</p>
          ${renderInfoTooltip({
            id: "outbound-webhook-intro-tooltip",
            label: "Entenda como o webhook de saída funciona",
            content: "Avisa uma URL HTTPS pública quando chega mensagem nova ao vivo em conversa liberada, isto é, contato individual ou grupo. O aviso não leva texto, mídia, legenda nem telefone do remetente: o receptor recebe o <code>chat_id</code> e chama <code>get_messages</code> para ler a conversa. As mensagens são agrupadas em janela fixa de 60 segundos por conversa, contada da primeira mensagem do lote; mensagens seguintes não reiniciam nem estendem o prazo.",
          })}
        </div>
      </div>
      ${statusBadge}
    </div>
    ${notice ? inlineNoticeHtml(notice) : ""}
    ${error}
    ${revealed}
    ${autoDisabledNotice}
    ${secretPreview}
    <form id="outbound-webhook-save-form" method="post" action="/settings/outbound-webhook" class="stack-sm outbound-webhook-form">
      <div class="field">
        <label for="outbound-webhook-url">URL do webhook</label>
        <input id="outbound-webhook-url" name="url" type="url" maxlength="2048" value="${esc(draftUrl)}" placeholder="https://seu-receptor.example/webhook" autocomplete="off" spellcheck="false" aria-describedby="outbound-webhook-url-hint outbound-webhook-url-tooltip">
        <div class="privacy-info-row">
          <span id="outbound-webhook-url-hint" class="small muted">Use uma URL HTTPS pública.</span>
          ${renderInfoTooltip({
            id: "outbound-webhook-url-tooltip",
            label: "Entenda os requisitos da URL do webhook",
            content: "Precisa ser uma URL HTTPS pública. Endereços locais, privados ou reservados são recusados e redirecionamentos não são seguidos.",
          })}
        </div>
      </div>
      <fieldset class="outbound-webhook-filters">
        <legend>Filtros</legend>
        <label class="outbound-webhook-filter">
          <input type="radio" name="chat_scope" value="allowed"${scope === "allowed" ? " checked" : ""}>
          <span><strong>Conversas liberadas</strong> — contatos individuais e grupos, em “Só leitura” ou “Ler e enviar”.</span>
        </label>
        <label class="outbound-webhook-filter">
          <input type="radio" name="chat_scope" value="reply"${scope === "reply" ? " checked" : ""}>
          <span><strong>Somente “Ler e enviar”</strong> — contatos individuais e grupos com envio liberado.</span>
        </label>
        <label class="outbound-webhook-filter">
          <input type="checkbox" name="mentions_only" value="1"${mentionsOnly ? " checked" : ""}>
          <span><strong>Somente quando eu for mencionado diretamente</strong></span>
        </label>
        <div class="privacy-info-row">
          <p class="small muted">Menções gerais não contam.</p>
          ${renderInfoTooltip({
            id: "outbound-webhook-mentions-tooltip",
            label: "Entenda como funciona o filtro de menções diretas",
            content: "Menção direta é típica de grupos; com este filtro, conversas individuais quase nunca disparam. Menções gerais como @todos ou @all não contam como menção direta.",
          })}
        </div>
      </fieldset>
      <fieldset class="outbound-webhook-filters">
        <legend>Tipo de conversa</legend>
        <label class="outbound-webhook-filter">
          <input type="radio" name="chat_kind" value="all"${chatKind === "all" ? " checked" : ""}>
          <span>Contatos e grupos</span>
        </label>
        <label class="outbound-webhook-filter">
          <input type="radio" name="chat_kind" value="contacts"${chatKind === "contacts" ? " checked" : ""}>
          <span>Só contatos</span>
        </label>
        <label class="outbound-webhook-filter">
          <input type="radio" name="chat_kind" value="groups"${chatKind === "groups" ? " checked" : ""}>
          <span>Só grupos</span>
        </label>
        <div class="privacy-info-row">
          <p class="small muted">O padrão avisa contatos e grupos.</p>
          ${renderInfoTooltip({
            id: "outbound-webhook-chat-kind-tooltip",
            label: "Entenda o filtro de tipo de conversa do webhook",
            content: "Contatos e grupos mantém o comportamento atual. Só contatos ignora grupos. Só grupos ignora conversas individuais. A escolha combina com o filtro de conversas liberadas ou só “Ler e enviar” e com menção direta.",
          })}
        </div>
      </fieldset>
      <fieldset class="outbound-webhook-filters outbound-webhook-tag-filter">
        <legend>Filtrar por tags</legend>
        ${tagOptionsError ? "" : `<input type="hidden" name="tag_filter_submitted" value="1">`}
        <div class="privacy-info-row">
          <p class="small muted">Avisar quando a conversa tiver qualquer uma das tags selecionadas.</p>
          ${renderInfoTooltip({
            id: "outbound-webhook-tags-tooltip",
            label: "Entenda o filtro de tags do webhook",
            content: "Selecione as tags para receber avisos somente dessas conversas e grupos. Sem seleção, valem apenas os outros filtros.",
          })}
        </div>
        ${tagOptionsError
          ? `<p class="small outbound-webhook-tag-error" role="alert">${esc(tagOptionsError)}</p>`
          : tagOptions.length > 0
          ? `<div class="outbound-webhook-tag-options" role="group" aria-label="Filtrar por tags">${tagOptions.map((tag) => {
              const checked = selectedTagIds.has(tag.id);
              const chipClass = tag.colorKey === "custom"
                ? "tag-chip tag-chip-custom"
                : `tag-chip tag-chip-${tag.colorKey}`;
              return `<label class="outbound-webhook-tag-option">
                <input type="checkbox" name="tag_ids" value="${esc(tag.id)}"${checked ? " checked" : ""}>
                <span class="${esc(chipClass)}" style="background:${esc(tag.bg)};color:${esc(tag.fg)}">${esc(tag.name)}</span>
              </label>`;
            }).join("")}</div>`
          : `<p class="small muted outbound-webhook-tag-empty">Você ainda não tem tags. Crie uma na aba Contatos ou Grupos para usar o filtro.</p>`}
      </fieldset>
      <fieldset class="outbound-webhook-filters outbound-webhook-tag-options-group">
        <legend>Opções das tags</legend>
        <input type="hidden" name="tag_options_submitted" value="1">
        <label class="outbound-webhook-filter">
          <input type="checkbox" name="include_tag_names" value="1"${includeTagNames ? " checked" : ""}>
          <span>
            <strong>Enviar nomes das tags no aviso</strong>
            <span class="small muted outbound-webhook-option-help">Os nomes das tags serão enviados ao endereço configurado. Não use telefones ou informações sensíveis nos nomes.</span>
          </span>
        </label>
        <label class="outbound-webhook-filter">
          <input type="checkbox" name="allow_assistant_tag_changes" value="1"${allowAssistantTagChanges ? " checked" : ""}>
          <span>
            <strong>Permitir que o assistente altere quais conversas geram avisos</strong>
            <span class="small muted outbound-webhook-option-help">Libera o assistente a adicionar ou remover tags usadas neste filtro via MCP. Excluir uma tag do filtro continua bloqueado.</span>
          </span>
        </label>
      </fieldset>
      <div class="outbound-webhook-actions">
        ${renderActionTooltip({
          id: "outbound-webhook-save-tooltip",
          label: "Salvar webhook",
          buttonClass: "btn btn-primary btn-sm",
          icon: ICONS.save,
          formId: "outbound-webhook-save-form",
          formAction: "/settings/outbound-webhook",
        })}
      </div>
    </form>
    ${actions}
    <div class="outbound-webhook-status">
      ${lastDelivery}
      <p class="small muted">Falhas consecutivas: <strong>${data.consecutiveFailures}</strong></p>
      <div class="privacy-info-row">
        <p class="small muted">Avisos assinados; histórico sem conteúdo.</p>
        ${renderInfoTooltip({
          id: "outbound-webhook-signing-tooltip",
          label: "Entenda a assinatura e o histórico do webhook",
          content: "O payload é assinado com HMAC-SHA256 e tem janela de replay de 300 segundos. O histórico guarda no máximo 20 entregas e nunca inclui o conteúdo das mensagens.",
        })}
      </div>
    </div>
  </section>`;
}

function renderPrivacyTab(input: {
  config: AppConfig;
  mode: PermissionMode;
  retention: number;
  summary: PrivacySummary;
  outboundWebhook?: OutboundWebhookPanelData;
  noticeCode?: string;
}): string {
  const notice = noticeMessage(input.noticeCode);
  const outboundNotice = notice && input.noticeCode?.startsWith("outbound_") ? notice : null;
  const syncNotice = notice && input.noticeCode?.startsWith("sync_history_") ? notice : null;
  const cacheNotice = notice && (
    input.noticeCode === "cache_cleared"
    || input.noticeCode === "cache_session_renewed"
    || input.noticeCode === "wipe_session_renewed"
  ) ? notice : null;
  const modeNotice = notice && (input.noticeCode === "mode_updated" || input.noticeCode === "mode_session_renewed") ? notice : null;
  const retentionNotice = notice && (
    input.noticeCode === "retention_updated" || input.noticeCode === "retention_session_renewed"
  ) ? notice : null;
  const modeCard = (value: PermissionMode, title: string, desc: string) => `
    <form method="post" action="/settings/mode" style="display:contents;">
      <input type="hidden" name="mode" value="${value}">
      <button type="submit" class="option-card${input.mode === value ? " is-active" : ""}" style="text-align:left;width:100%;">
        <strong>${title}${input.mode === value ? ` <span class="badge badge-navy" style="margin-left:0.35rem;">Ativo</span>` : ""}</strong>
        <span>${desc}</span>
      </button>
    </form>`;

  const retentionCard = (hours: RetentionHours, title: string, desc: string) => `
    <form method="post" action="/settings/retention" style="display:contents;">
      <input type="hidden" name="hours" value="${hours}">
      <button type="submit" class="option-card${input.retention === hours ? " is-active" : ""}" style="text-align:left;width:100%;">
        <strong>${title}${input.retention === hours ? ` <span class="badge badge-navy" style="margin-left:0.35rem;">Ativo</span>` : ""}</strong>
        <span>${desc}</span>
      </button>
    </form>`;

  return `<div class="panel-stack">
    <section class="open-source-card" aria-labelledby="open-source-panel-title">
      <div class="open-source-card-icon">${ICONS.github}</div>
      <div class="open-source-card-body">
        <span class="open-source-card-kicker">Open source · Licença MIT</span>
        <h2 id="open-source-panel-title">Código aberto para você auditar ou rodar no seu servidor</h2>
        <div class="privacy-info-row">
          <p>Audite ou hospede no seu servidor.</p>
          ${renderInfoTooltip({
            id: "privacy-open-source-tooltip",
            label: "Entenda a licença e o código aberto do Zapiro",
            content: "O Zapiro é um projeto open source sob licença MIT. Você pode auditar todo o código-fonte no GitHub para verificar como o servidor trata suas mensagens ou rodar o Zapiro no próprio servidor (self-hosted).",
          })}
        </div>
        <div class="open-source-card-actions">
          <a class="btn btn-secondary btn-sm" href="${OPEN_SOURCE_URL}" target="_blank" rel="noopener noreferrer">${ICONS.github} Ver código no GitHub</a>
        </div>
      </div>
    </section>

    <section class="panel-card" id="sync-history">
      <div class="panel-card-head">
        <div>
          <h2>Sincronizar histórico</h2>
        </div>
      </div>
      ${syncNotice ? inlineNoticeHtml(syncNotice) : ""}
      <div class="danger-actions">
        <form method="post" action="/settings/sync-history">
          <button class="btn btn-secondary" type="submit">Sincronizar histórico agora</button>
        </form>
        ${renderInfoTooltip({
          id: "sync-history-tooltip",
          label: "Entenda como funciona a sincronização de histórico",
          content: "Pede ao seu celular as mensagens recentes das conversas liberadas, por exemplo logo depois de liberar uma conversa ou grupo. A referência técnica (identificador, direção e horário, sem conteúdo) da mensagem mais recente de cada conversa liberada fica guardada criptografada no banco para permitir buscar o histórico mesmo depois que as mensagens saem da memória temporária. Conversas bloqueadas não guardam essa referência. O conteúdo continua só na memória temporária, dentro do seu prazo de retenção.",
        })}
      </div>
    </section>

    ${renderOutboundWebhookSection(input.outboundWebhook ?? {
      configured: false,
      url: "",
      enabled: false,
      chatScope: "allowed",
      chatKind: "all",
      mentionsOnly: false,
      maskedSecret: null,
      consecutiveFailures: 0,
      disabledReason: null,
      disabledAt: null,
      lastDeliveryAt: null,
      lastDeliveryOk: null,
      lastHttpStatus: null,
      lastError: null,
    }, outboundNotice)}

    <section class="panel-card" id="privacy-control">
      <div class="panel-card-head">
        <div>
          <h2>Controle e exclusão</h2>
          <p>Apague o cache ou encerre a conexão agora.</p>
        </div>
      </div>
      ${cacheNotice ? inlineNoticeHtml(cacheNotice) : ""}
      <div class="danger-actions">
        <form method="post" action="/settings/cache/clear" data-confirm-title="Limpar apenas o cache de mensagens?" data-confirm-body="Apaga o conteúdo das mensagens em cache. A referência técnica criptografada das conversas liberadas (identificador, direção e horário, sem conteúdo) permanece no banco para permitir buscar o histórico; a conexão e as permissões continuam." data-confirm-label="Limpar cache agora">
          <button class="btn btn-secondary" type="submit">${ICONS.trash} Limpar cache de mensagens</button>
        </form>
        <form method="post" action="/wipe" data-confirm-title="Desconectar e apagar tudo agora?" data-confirm-body="Encerra a sessão no WhatsApp, remove a integração não oficial, revoga os agentes OAuth e apaga chats, mensagens e registros de envio, incluindo a configuração e o histórico do webhook de saída. Também apaga suas tags e o filtro de tags do webhook." data-confirm-label="Sim, desconectar e apagar tudo">
          <button class="btn btn-danger" type="submit">${ICONS.trash} Desconectar e apagar tudo agora</button>
        </form>
      </div>
      <div class="small muted">
        Documentos: <a href="/privacidade">Privacidade</a> · <a href="/termos">Termos</a> · <a href="/seguranca">Segurança</a> · <a href="/termos#api-nao-oficial">Entenda os riscos da API não oficial</a>
      </div>
    </section>

    <section class="panel-card">
      <div class="panel-card-head">
        <div>
          <h2>O que está guardado agora</h2>
          <p>Dados reais da sua conta, sem estimativas.</p>
        </div>
        <span class="badge badge-read">AES-256-GCM</span>
      </div>
      <div class="summary-grid">
        <div class="stat-card">
          <span class="stat-label">Mensagens em cache</span>
          <span class="stat-value">${input.summary.cachedMessages}</span>
          <span class="stat-hint">só em memória, criptografado</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Áudios / mídias</span>
          <span class="stat-value" style="color:var(--reply-solid);">0</span>
          <span class="stat-hint">descartados após leitura</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Conversas</span>
          <span class="stat-value">${input.summary.totalChats}</span>
          <span class="stat-hint">${input.summary.groupChats} grupo(s)</span>
        </div>
        <div class="stat-card">
          <span class="stat-label">Agentes</span>
          <span class="stat-value">${input.summary.activeAgentsCount}</span>
          <span class="stat-hint">via OAuth 2.1 + PKCE</span>
        </div>
      </div>
      <div class="row-between small muted" style="padding-top:0.25rem;">
        <span>Mais antiga: <strong>${esc(formatDateTime(input.summary.oldestMessageAt))}</strong></span>
        <span>Próxima expiração: <strong>${esc(formatDateTime(input.summary.nextExpiryAt))}</strong></span>
      </div>
    </section>

    <section class="panel-card">
      <div class="panel-card-head">
        <div>
          <h2>Mídia e transcrição</h2>
          <div class="privacy-info-row">
            <p>${renderMediaPrivacySummary(input.config)}</p>
            ${renderInfoTooltip({
              id: "privacy-media-tooltip",
              label: "Entenda como mídias e transcrições são tratadas",
              content: renderMediaPrivacyText(input.config),
            })}
          </div>
        </div>
      </div>
    </section>

    <section class="panel-card" id="privacy-mode">
      <div class="panel-card-head">
        <div>
          <h2>Modo padrão de leitura</h2>
          <p>Conversas e grupos novos começam em só leitura; o envio fica bloqueado até você liberar por conversa.</p>
        </div>
      </div>
      ${modeNotice ? inlineNoticeHtml(modeNotice) : ""}
      <div class="option-grid">
        ${modeCard("except_blocked", "Tudo, exceto bloqueados", "Conversas e grupos novos em só leitura; você pode bloquear ou liberar o envio quando quiser.")}
        ${modeCard("allowlist", "Só o que eu liberar", "O agente lê apenas o que você liberar.")}
      </div>
    </section>

    <section class="panel-card" id="privacy-retention">
      <div class="panel-card-head">
        <div>
          <h2>Retenção do cache</h2>
          <p>Só em memória, criptografado e com expiração automática.</p>
        </div>
      </div>
      ${retentionNotice ? inlineNoticeHtml(retentionNotice) : ""}
      <div class="option-grid">
        ${retentionCard(1, "1 hora", "Só o contexto da última hora.")}
        ${retentionCard(6, "6 horas", "Um turno de trabalho.")}
        ${retentionCard(24, "24 horas (padrão)", "Um dia completo.")}
        ${retentionCard(72, "3 dias", "Três dias de contexto.")}
        ${retentionCard(120, "5 dias", "Quase uma semana.")}
        ${retentionCard(168, "7 dias", "Uma semana: o máximo disponível.")}
      </div>
      <p class="small muted">Quanto maior o prazo, mais conteúdo de mensagens fica retido na memória temporária até expirar.</p>
    </section>
  </div>`;
}

export function panelPage(input: {
  config: AppConfig;
  email: string;
  phone: string | null;
  mode: PermissionMode;
  retention: number;
  chats?: Array<ChatRow & { opaqueId: string }>;
  chatPage?: ChatPageResult;
  summary: PrivacySummary;
  agents: ActiveAgentRow[];
  activeTab?: PanelTab;
  selectedJid?: string | null;
  noticeCode?: string;
  justConnected?: boolean;
  /** Uso do MCP (mcp_call_log) para o popover do status do número. */
  mcpUsage?: McpUsageSummary;
  /** Configuração e status do webhook de saída exibidos na aba Privacidade. */
  outboundWebhook?: OutboundWebhookPanelData;
  /** Dados do painel de tags exibido nas abas Contatos e Grupos. */
  chatTags?: ChatTagsPanelData;
}): string {
  const activeTab: PanelTab = input.activeTab ?? "conversas";
  const notice = noticeMessage(input.noticeCode);
  const noticeIsInlineOnPrivacyTab = activeTab === "privacidade" && isPrivacySectionNotice(input.noticeCode);
  const noticeIsInlineOnChatsTab = (activeTab === "conversas" || activeTab === "grupos") && isChatTagNotice(input.noticeCode);
  const noticeIsInline = noticeIsInlineOnPrivacyTab || noticeIsInlineOnChatsTab;
  const noticeHtml = notice && !noticeIsInline
    ? `<div class="callout callout-${notice.kind === "ok" ? "ok" : notice.kind === "warn" ? "warn" : "info"} notice-banner" role="status">${notice.kind === "ok" ? ICONS.check : ICONS.info}<div>${esc(notice.text)}</div></div>`
    : "";

  const titles: Record<PanelTab, string> = {
    conversas: "Contatos e Permissões",
    grupos: "Grupos",
    agentes: "Agentes Conectados",
    privacidade: "Privacidade e Dados",
  };
  const headings: Record<PanelTab, string> = {
    conversas: "Contatos: o que sua IA pode ler ou responder",
    grupos: "Grupos: só leitura por padrão, como as conversas",
    agentes: "Agentes de IA conectados à sua conta",
    privacidade: "Privacidade, retenção e exclusão de dados",
  };
  const activeTabKey: PanelTab = activeTab === "grupos" ? "grupos" : activeTab;

  const content = activeTab === "agentes"
    ? renderAgentsTab({ config: input.config, agents: input.agents, summary: input.summary })
    : activeTab === "privacidade"
      ? renderPrivacyTab({ config: input.config, mode: input.mode, retention: input.retention, summary: input.summary, outboundWebhook: input.outboundWebhook, noticeCode: input.noticeCode })
      : renderChatsTab({
          scope: activeTab === "grupos" ? "grupos" : "conversas",
          mode: input.mode,
          retention: input.retention,
          chats: input.chats ?? [],
          chatPage: input.chatPage,
          summary: input.summary,
          selectedJid: input.selectedJid ?? null,
          justConnected: input.justConnected,
          chatTags: input.chatTags,
        });

  const body = `
    ${appHeader({
      email: input.email,
      phone: input.phone,
      activeTab: activeTabKey,
      connected: true,
      statusDetails: {
        retention: input.retention,
        usage: input.mcpUsage ?? { queries7d: 0, sentMessages7d: 0, totalCalls7d: 0, lastCallAt: null, lastClientName: null },
        permissions: {
          reply: input.summary.replyChats,
          read: input.summary.readOnlyChats,
          blocked: input.summary.blockedChats,
        },
      },
    })}
    <main class="app-main" id="main-content" tabindex="-1">
      <h1 class="sr-only">${esc(headings[activeTabKey])}</h1>
      ${noticeHtml}
      ${content}
    </main>
    ${appFooterMini(input.config)}
    <div class="toast-root" id="toast-root" aria-live="polite"></div>
    <div class="modal-backdrop settings-backdrop" id="settings-modal" hidden>
      <div class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="general-settings-title">
        ${renderGeneralSettings({ mode: input.mode, summary: input.summary, tab: activeTabKey, noticeCode: input.noticeCode })}
      </div>
    </div>
    <div class="modal-backdrop" id="confirm-modal" hidden>
      <div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title" aria-describedby="confirm-modal-body">
        <h2 id="confirm-modal-title">Confirmar ação</h2>
        <p id="confirm-modal-body"></p>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="confirm-modal-cancel">Cancelar</button>
          <button type="button" class="btn btn-danger btn-sm" id="confirm-modal-ok">Confirmar</button>
        </div>
      </div>
    </div>`;

  return baseDocument({
    title: titles[activeTabKey],
    bodyClass: "app-body",
    includeScript: true,
    body,
  });
}

export function sendMediaPage(input: {
  token?: string | null;
  chatName?: string | null;
  maskedPhone?: string | null;
  caption?: string | null;
  error?: string | null;
  expiresAt?: string | null;
}): string {
  const hasToken = typeof input.token === "string" && input.token.length > 0 && !input.error;
  const destination = input.chatName || "Conversa";
  const phoneLine = input.maskedPhone ? `<span class="send-media-phone">${esc(input.maskedPhone)}</span>` : "";
  const content = hasToken
    ? `<section class="card stack send-media-card">
        <div class="stack-sm">
          <span class="badge badge-navy" style="width:fit-content;">Envio de arquivo</span>
          <h1>Enviar arquivo para ${esc(destination)}</h1>
          <p class="doc-meta">${phoneLine}${phoneLine ? " · " : ""}Link temporário e de uso único${input.expiresAt ? ` · expira em ${esc(input.expiresAt)}` : ""}</p>
        </div>
        <form class="stack-md send-media-form" data-send-media data-send-media-token="${esc(input.token ?? "")}">
          <div class="field">
            <label for="send-media-page-caption">Legenda (opcional)</label>
            <textarea id="send-media-page-caption" name="caption" rows="2" maxlength="1024" placeholder="Legenda da imagem ou do PDF">${esc(input.caption ?? "")}</textarea>
          </div>
          <div class="field">
            <label for="send-media-page-file">Arquivo</label>
            <input id="send-media-page-file" type="file" name="file" accept=".jpg,.jpeg,.png,.webp,.pdf" required data-media-file>
            <span class="small muted">Imagens JPEG, PNG ou WebP até 5 MB; PDF até 10 MB. Imagens perdem EXIF/GPS e WebP vira JPEG antes do envio.</span>
          </div>
          <div class="send-media-preview" data-media-preview hidden></div>
          <p class="small muted" data-send-media-status role="status" aria-live="polite"></p>
          <div class="modal-actions">
            <a class="btn btn-secondary btn-sm" href="/?tab=conversas">Cancelar</a>
            <button type="submit" class="btn btn-primary btn-sm" data-send-media-submit>Enviar</button>
          </div>
        </form>
      </section>`
    : `<section class="card stack send-media-card">
        <div class="stack-sm">
          <span class="badge badge-navy" style="width:fit-content;">Envio de arquivo</span>
          <h1>${input.error ? "Não foi possível abrir este link" : "Enviar arquivo"}</h1>
          <p>${esc(input.error ?? "Este link expirou ou já foi usado.")}</p>
        </div>
        <a class="btn btn-secondary btn-sm" href="/?tab=conversas">Voltar ao painel</a>
      </section>`;
  const body = `<main class="app-main" id="main-content" tabindex="-1">
      ${content}
    </main>
    <div class="toast-root" id="toast-root" aria-live="polite"></div>`;
  return baseDocument({
    title: "Enviar arquivo",
    bodyClass: "app-body",
    includeScript: true,
    body,
  });
}

export function permissionFromForm(value: string): ChatPermission | null {
  if (value === "blocked" || value === "read" || value === "reply") return value;
  return null;
}
