(() => {
  const toastRoot = document.getElementById("toast-root");

  function showToast(message, isError = false) {
    if (!toastRoot) return;
    const el = document.createElement("div");
    el.className = isError ? "toast is-error" : "toast";
    // Erros são anunciados imediatamente; confirmações, de forma educada.
    el.setAttribute("role", isError ? "alert" : "status");
    if (!isError) el.setAttribute("aria-live", "polite");
    el.textContent = message;
    toastRoot.appendChild(el);
    setTimeout(() => el.remove(), isError ? 6000 : 3200);
  }

  const PERM_SVGS = {
    reply: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>',
    read: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    blocked: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>',
  };

  function permIconFor(perm) {
    if (perm === "reply") return { cls: "perm-icon perm-icon-reply", label: "Ler e enviar", title: "Ler e enviar", svg: PERM_SVGS.reply };
    // Mesma regra do servidor (canRead): em allowlist, "read" continua legível; bloqueado usa sempre o círculo cortado.
    if (perm === "read") {
      return { cls: "perm-icon perm-icon-read", label: "Só leitura", title: "Só leitura", svg: PERM_SVGS.read };
    }
    return { cls: "perm-icon perm-icon-blocked", label: "Bloqueado", title: "Bloqueado", svg: PERM_SVGS.blocked };
  }

  /* ---------------- Copiar para a área de transferência ---------------- */

  const copyFeedbackTimers = new WeakMap();

  document.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-copy]");
    if (!btn) return;
    const text = btn.getAttribute("data-copy") || "";
    try {
      await navigator.clipboard.writeText(text);
      showToast("Copiado para a área de transferência.");
      const previous = copyFeedbackTimers.get(btn);
      if (previous?.timer) clearTimeout(previous.timer);
      const original = previous?.original ?? btn.innerHTML;
      btn.innerHTML = "Copiado!";
      btn.classList.add("is-copied");
      const timer = setTimeout(() => {
        btn.innerHTML = original;
        btn.classList.remove("is-copied");
        copyFeedbackTimers.delete(btn);
      }, 2000);
      copyFeedbackTimers.set(btn, { original, timer });
    } catch {
      showToast("Não foi possível copiar automaticamente.", true);
    }
  });

  /* ---------------- Copiar segredo do webhook ---------------- */

  (() => {
    const secretButtons = Array.from(document.querySelectorAll("[data-outbound-copy]"));
    if (secretButtons.length === 0) return;
    const CHECK_ICON = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
    const COPIED_MS = 2000;
    const timers = new WeakMap();
    const originalIcons = new WeakMap();
    const announceTimers = new WeakMap();

    const announce = (statusEl, message) => {
      if (!statusEl) return;
      const previous = announceTimers.get(statusEl);
      if (previous) window.clearTimeout(previous);
      statusEl.textContent = "";
      const timer = window.setTimeout(() => {
        statusEl.textContent = message;
        announceTimers.delete(statusEl);
      }, 20);
      announceTimers.set(statusEl, timer);
    };

    const copyWithFallback = async (text, button) => {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch {
          // Contexto inseguro ou permissão recusada: tenta o fallback abaixo.
        }
      }
      const previousFocus = document.activeElement instanceof window.HTMLElement ? document.activeElement : null;
      let textarea = null;
      try {
        textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.setAttribute("tabindex", "-1");
        textarea.style.position = "fixed";
        textarea.style.top = "0";
        textarea.style.left = "-9999px";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        if (typeof textarea.setSelectionRange === "function") {
          textarea.setSelectionRange(0, textarea.value.length);
        }
        return document.execCommand("copy") === true;
      } catch {
        return false;
      } finally {
        if (textarea) {
          textarea.value = "";
          textarea.remove();
        }
        const focusTarget = button && button.isConnected
          ? button
          : previousFocus && previousFocus.isConnected ? previousFocus : null;
        if (focusTarget && typeof focusTarget.focus === "function") {
          focusTarget.focus({ preventScroll: true });
        }
      }
    };

    const showCopied = (btn) => {
      const previous = timers.get(btn);
      if (previous) window.clearTimeout(previous);
      const icon = btn.querySelector("[data-outbound-copy-icon]");
      const label = btn.querySelector("[data-outbound-copy-label]");
      if (icon && !originalIcons.has(icon)) originalIcons.set(icon, icon.innerHTML);
      if (icon) icon.innerHTML = CHECK_ICON;
      if (label) {
        label.textContent = "Copiado";
        label.hidden = false;
      }
      btn.classList.add("is-copied");
      const timer = window.setTimeout(() => {
        if (icon) icon.innerHTML = originalIcons.get(icon) || "";
        if (label) {
          label.hidden = true;
          label.textContent = "";
        }
        btn.classList.remove("is-copied");
        timers.delete(btn);
      }, COPIED_MS);
      timers.set(btn, timer);
    };

    document.addEventListener("click", async (event) => {
      const btn = event.target instanceof Element ? event.target.closest("[data-outbound-copy]") : null;
      if (!btn) return;
      event.preventDefault();
      const secretEl = document.querySelector("[data-outbound-secret]");
      const secret = secretEl ? String(secretEl.textContent || "").trim() : "";
      const callout = btn.closest(".outbound-webhook-secret-callout");
      const statusEl = callout ? callout.querySelector("[data-outbound-copy-status]") : null;
      const errorEl = callout ? callout.querySelector("[data-outbound-copy-error]") : null;
      const showError = (message) => {
        if (!errorEl) return;
        errorEl.textContent = message;
        errorEl.hidden = !message;
      };
      const COPY_ERROR = "Não foi possível copiar o segredo. Selecione o texto e copie manualmente.";
      if (!secret) {
        showError(COPY_ERROR);
        announce(statusEl, COPY_ERROR);
        return;
      }
      const copied = await copyWithFallback(secret, btn);
      if (copied) {
        showError("");
        showCopied(btn);
        announce(statusEl, "Segredo copiado.");
      } else {
        showError(COPY_ERROR);
        announce(statusEl, COPY_ERROR);
      }
    });
  })();

  /* ---------------- Abas de pareamento (acessíveis por teclado) ---------------- */

  const pairTabs = Array.from(document.querySelectorAll("[data-pair-tab]"));
  const pairPanels = Array.from(document.querySelectorAll("[data-pair-panel]"));

  if (pairTabs.length > 0) {
    let manualSelection = false;
    const selectTab = (target, focus = false, manual = false) => {
      if (manual) manualSelection = true;
      pairTabs.forEach((item) => {
        const active = item.getAttribute("data-pair-tab") === target;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-selected", active ? "true" : "false");
        item.setAttribute("tabindex", active ? "0" : "-1");
        if (active && focus) item.focus();
      });
      pairPanels.forEach((panel) => {
        const active = panel.getAttribute("data-pair-panel") === target;
        panel.classList.toggle("hidden", !active);
        panel.hidden = !active;
      });
    };

    pairTabs.forEach((tab, index) => {
      tab.addEventListener("click", () => selectTab(tab.getAttribute("data-pair-tab"), false, true));
      tab.addEventListener("keydown", (event) => {
        let next = null;
        if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % pairTabs.length;
        if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + pairTabs.length) % pairTabs.length;
        if (event.key === "Home") next = 0;
        if (event.key === "End") next = pairTabs.length - 1;
        if (next === null) return;
        event.preventDefault();
        const target = pairTabs[next];
        selectTab(target.getAttribute("data-pair-tab"), true, true);
      });
    });

    // Sem ?method= e sem código exibido, alinha a aba ao viewport. Fora disso a
    // escolha do servidor (ou do usuário) prevalece.
    const hasMethodParam = new URLSearchParams(window.location.search).has("method");
    const hasPairingCode = Boolean(document.getElementById("pair-code-value"));
    if (!manualSelection && !hasMethodParam && !hasPairingCode) {
      const preferred = window.matchMedia("(max-width: 768px)").matches ? "phone" : "qr";
      selectTab(preferred);
    }
  }

  const PAIR_ACCEPT_KEY = "zapiro.pairAccept";
  // Sair da conta esquece o aceite lembrado nesta aba, para a próxima conta marcar de novo.
  document.querySelectorAll('form[action="/logout"]').forEach((form) => {
    form.addEventListener("submit", () => {
      try { window.sessionStorage.removeItem(PAIR_ACCEPT_KEY); } catch { /* sem armazenamento */ }
    });
  });

  /* ---------------- Aceite obrigatório antes de conectar ---------------- */

  const pairAccepts = Array.from(document.querySelectorAll("[data-pair-accept]"));
  const pairSubmits = Array.from(document.querySelectorAll("[data-pair-submit]"));

  if (pairAccepts.length > 0) {
    const pairAcceptHints = Array.from(document.querySelectorAll("[data-pair-accept-hint]"));
    // Lembra o aceite só nesta aba do navegador, para gerar outro código (por exemplo,
    // depois de expirar) sem remarcar a caixa. Nada é gravado de forma persistente.
    const readPairAccept = () => {
      try { return window.sessionStorage.getItem(PAIR_ACCEPT_KEY) === "1"; } catch { return false; }
    };
    const writePairAccept = (accepted) => {
      try {
        if (accepted) window.sessionStorage.setItem(PAIR_ACCEPT_KEY, "1");
        else window.sessionStorage.removeItem(PAIR_ACCEPT_KEY);
      } catch { /* navegador sem armazenamento: segue só com o estado da página */ }
    };
    const syncPairAccept = () => {
      const accepted = pairAccepts.some((checkbox) => checkbox.checked);
      pairSubmits.forEach((button) => {
        button.disabled = !accepted;
      });
      pairAcceptHints.forEach((hint) => {
        hint.hidden = accepted;
      });
    };
    // Depois do erro "marque o aceite", respeita o servidor e não restaura o aceite lembrado.
    if (!document.querySelector("[data-pair-accept-error]") && readPairAccept()) {
      pairAccepts.forEach((checkbox) => { checkbox.checked = true; });
    }
    if (pairAccepts.some((checkbox) => checkbox.checked)) writePairAccept(true);
    pairAccepts.forEach((checkbox) => {
      checkbox.addEventListener("change", () => {
        // Um único aceite vale para os dois modos; mantém os checkboxes em sincronia.
        pairAccepts.forEach((other) => { other.checked = checkbox.checked; });
        writePairAccept(checkbox.checked);
        syncPairAccept();
      });
    });
    syncPairAccept();
    // Voltando pelo bfcache, o navegador pode restaurar o check sem o estado do botão.
    window.addEventListener("pageshow", syncPairAccept);
  }

  /* ---------------- Polling de pareamento ---------------- */

  const pairCodeTimer = document.querySelector("[data-pair-code-timer]");
  const pairPhoneForm = document.querySelector("[data-pair-phone-form]");
  const pairShowForm = document.querySelector("[data-pair-show-form]");
  const pairPhoneInput = document.getElementById("pair-phone");

  function revealPhoneForm() {
    if (!pairPhoneForm) return;
    pairPhoneForm.hidden = false;
    pairPhoneForm.classList.remove("hidden");
    if (pairPhoneInput && typeof pairPhoneInput.focus === "function") {
      pairPhoneInput.focus();
    }
  }

  if (pairCodeTimer) {
    const totalSeconds = Number(pairCodeTimer.getAttribute("data-pair-code-timer")) || 120;
    // O prazo é fixo em wall-clock: se a aba ficar em segundo plano (WhatsApp no
    // celular), o contador não "ganha" tempo ao voltar; ele recalcula pelo prazo.
    const deadline = Date.now() + totalSeconds * 1000;
    const renderTimer = (seconds) => {
      const safe = Math.max(seconds, 0);
      const minutes = Math.floor(safe / 60);
      pairCodeTimer.textContent = "Código válido por ~" + minutes + ":" + String(safe % 60).padStart(2, "0");
    };
    let timerId = null;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (remaining <= 0) {
        if (timerId) {
          window.clearInterval(timerId);
          timerId = null;
        }
        pairCodeTimer.textContent = "Código expirado — gere um novo código";
        // Não abre o formulário sozinho: só o clique em "Gerar outro código" faz isso.
        return;
      }
      renderTimer(remaining);
    };
    renderTimer(totalSeconds);
    timerId = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") tick();
    });
  }

  if (pairShowForm) {
    pairShowForm.addEventListener("click", () => {
      revealPhoneForm();
    });
  }

  const pollEl = document.querySelector("[data-pairing-poll]");
  if (pollEl) {
    const url = pollEl.getAttribute("data-pairing-poll");
    const textEl = document.getElementById("pair-poll-text");
    const dotEl = document.getElementById("pair-poll-dot");
    let stopped = false;
    let inFlight = false;
    let restartAfterCurrent = false;
    let timerId = null;

    const schedule = (delay) => {
      if (stopped || !url) return;
      if (timerId) window.clearTimeout(timerId);
      timerId = window.setTimeout(poll, delay);
    };

    const markConnected = () => {
      stopped = true;
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (dotEl) dotEl.className = "status-dot";
      if (textEl) textEl.textContent = "WhatsApp conectado! Abrindo…";
      const pill = document.querySelector(".conn-pill");
      if (pill) {
        const dot = pill.querySelector(".status-dot");
        if (dot) dot.className = "status-dot";
        const sr = pill.querySelector(".sr-only");
        if (sr) sr.textContent = "— conectado";
        const label = Array.from(pill.querySelectorAll("span")).find(
          (span) => !span.classList.contains("status-dot") && !span.classList.contains("sr-only"),
        );
        if (label) label.textContent = "WhatsApp conectado";
      }
      window.location.replace("/?just_connected=1");
    };

    const poll = async () => {
      if (stopped || inFlight || !url) return;
      inFlight = true;
      let ok = false;
      try {
        const res = await fetch(url, {
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (res.ok) {
          ok = true;
          const data = await res.json();
          if (data.status === "connected" || data.loggedIn) {
            markConnected();
            return;
          }
          if (textEl) {
            textEl.textContent = data.status === "pairing"
              ? "Aguardando confirmação no WhatsApp…"
              : "Verificando conexão…";
          }
        }
      } catch {
        // silencia erros temporários de rede
      } finally {
        inFlight = false;
        if (!stopped) {
          if (restartAfterCurrent) {
            restartAfterCurrent = false;
            void poll();
          } else {
            schedule(ok ? 2500 : 4000);
          }
        }
      }
    };

    // Voltar do WhatsApp no celular deixa a aba em segundo plano; ao retornar,
    // consulta o status imediatamente em vez de esperar o próximo intervalo.
    const pollNow = () => {
      if (stopped || !url) return;
      if (inFlight) {
        restartAfterCurrent = true;
        return;
      }
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      void poll();
    };

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") pollNow();
    });
    window.addEventListener("focus", pollNow);
    window.addEventListener("pageshow", pollNow);
    pollNow();
  }

  /* ---------------- Modal de confirmação (foco preso e Escape) ---------------- */

  const modal = document.getElementById("confirm-modal");
  const modalTitle = document.getElementById("confirm-modal-title");
  const modalBody = document.getElementById("confirm-modal-body");
  const modalCancel = document.getElementById("confirm-modal-cancel");
  const modalOk = document.getElementById("confirm-modal-ok");
  let pendingForm = null;
  let lastFocused = null;

  function closeModal() {
    if (modal) modal.hidden = true;
    pendingForm = null;
    if (lastFocused && typeof lastFocused.focus === "function") lastFocused.focus();
    lastFocused = null;
  }

  function openModal(form) {
    document.dispatchEvent(new window.Event("zapiro:close-tooltips"));
    pendingForm = form;
    lastFocused = form.querySelector("button[type=submit]") || form;
    modalTitle.textContent = form.getAttribute("data-confirm-title") || "Confirmar ação";
    modalBody.textContent = form.getAttribute("data-confirm-body") || "";
    modalOk.textContent = form.getAttribute("data-confirm-label") || "Confirmar";
    modal.hidden = false;
    modalCancel.focus();
  }

  if (modal && modalCancel && modalOk) {
    modalCancel.addEventListener("click", closeModal);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeModal();
    });
    modal.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        // Não deixa o Esc chegar ao listener das configurações (que fecharia o modal de baixo também).
        event.stopPropagation();
        closeModal();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = [modalCancel, modalOk];
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    modalOk.addEventListener("click", () => {
      if (!pendingForm) return;
      const form = pendingForm;
      form.dataset.confirmed = "1";
      pendingForm = null;
      modal.hidden = true;
      form.submit();
    });
    document.addEventListener("submit", (event) => {
      const form = event.target.closest("form[data-confirm-title]");
      if (!form || form.dataset.confirmed === "1") return;
      event.preventDefault();
      openModal(form);
    });
  }

  /* ---------------- Configurações globais (modal pela engrenagem) ---------------- */

  const settingsModal = document.getElementById("settings-modal");
  const settingsOpeners = Array.from(document.querySelectorAll("[data-settings-open]"));
  if (settingsModal && settingsOpeners.length > 0) {
    let settingsOpener = null;
    const settingsFocusables = () =>
      Array.from(settingsModal.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"))
        .filter((el) => !el.disabled && el.offsetParent !== null);
    const openSettings = (opener) => {
      settingsOpener = opener;
      settingsModal.hidden = false;
      document.body.classList.add("modal-open");
      settingsOpeners.forEach((b) => b.setAttribute("aria-expanded", "true"));
      (settingsModal.querySelector("[data-settings-close]") || settingsModal).focus();
    };
    const closeSettings = () => {
      if (settingsModal.hidden) return;
      settingsModal.hidden = true;
      document.body.classList.remove("modal-open");
      settingsOpeners.forEach((b) => b.setAttribute("aria-expanded", "false"));
      if (settingsOpener && typeof settingsOpener.focus === "function") settingsOpener.focus();
      settingsOpener = null;
    };
    settingsOpeners.forEach((btn) => {
      btn.setAttribute("aria-expanded", "false");
      btn.addEventListener("click", () => openSettings(btn));
    });
    settingsModal.addEventListener("click", (event) => {
      if (event.target === settingsModal || event.target.closest("[data-settings-close]")) closeSettings();
    });
    document.addEventListener("keydown", (event) => {
      if (settingsModal.hidden) return;
      // O modal de confirmação fica por cima; deixa ele tratar o Esc primeiro.
      if (modal && !modal.hidden) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeSettings();
        return;
      }
      if (event.key !== "Tab") return;
      const items = settingsFocusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  /* ---------------- Painel de conversas (paginação via /api/chats) ---------------- */

  const shell = document.querySelector(".wa-shell");
  if (!shell) return;

  const scope = shell.getAttribute("data-panel-scope") === "grupos" ? "grupos" : "conversas";
  const listNoun = scope === "grupos" ? "grupos" : "contatos";
  const sidebar = document.querySelector(".wa-sidebar");
  const chatList = document.getElementById("chat-list");
  const searchInput = document.getElementById("chat-search");
  const filterChips = Array.from(document.querySelectorAll("[data-filter]"));
  const resultsStatus = document.getElementById("chat-results-status");
  const skeleton = document.getElementById("chat-skeleton");
  const footerEl = document.getElementById("chat-list-footer");
  const progressEl = document.getElementById("chat-list-progress");
  const loadMoreBtn = document.getElementById("chat-load-more");
  const syncIndicator = document.getElementById("chat-sync-indicator");
  const syncBanner = document.getElementById("chat-sync-banner");
  const syncBannerText = document.getElementById("chat-sync-banner-text");
  const refreshBtn = document.getElementById("chat-refresh-btn");
  const justConnected = new URLSearchParams(window.location.search).get("just_connected") === "1";
  const pageSize = Number(shell.getAttribute("data-panel-page-size")) || 40;

  const JUST_CONNECTED_TEXT = "WhatsApp conectado — sincronizando seus contatos e grupos. A lista atualiza sozinha em instantes.";
  const SYNCING_TEXT = "Sincronizando contatos e grupos…";
  let refreshBusy = false;
  let followUpSyncScheduled = false;
  let followUpSyncDone = false;

  const STATIC_SVGS = {
    users: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    chat: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
    selectCheck: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  };

  const TAG_COLORS = {
    slate: { bg: "#E2E8F0", fg: "#1E293B" },
    blue: { bg: "#DBEAFE", fg: "#1E3A8A" },
    teal: { bg: "#CCFBF1", fg: "#115E59" },
    green: { bg: "#DCFCE7", fg: "#14532D" },
    amber: { bg: "#FEF3C7", fg: "#78350F" },
    orange: { bg: "#FFEDD5", fg: "#7C2D12" },
    rose: { bg: "#FFE4E6", fg: "#881337" },
    violet: { bg: "#EDE9FE", fg: "#4C1D95" },
  };
  const TAG_HEX_RE = /^#[0-9a-fA-F]{6}$/;

  const tagFilterChips = Array.from(document.querySelectorAll("[data-tag-filter-id]"));
  const tagMatchButtons = Array.from(document.querySelectorAll("[data-tag-match]"));
  const tagFilterClear = document.querySelector("[data-tag-filter-clear]");
  const tagFilterStatus = document.querySelector("[data-tag-filter-status]");

  let activeFilter = "all";
  let counts = { all: Number(shell.getAttribute("data-panel-total")) || 0, reply: 0, read: 0, blocked: 0 };
  let currentTotal = counts.all;
  let nextOffset = Number(shell.getAttribute("data-panel-next-offset")) || 0;
  let hasMore = shell.getAttribute("data-panel-has-more") === "true" || shell.getAttribute("data-panel-has-more") === "1";
  let loading = false;
  let loadingMore = false;
  let requestController = null;
  let debounceTimer = null;
  const selectedIds = new Set();
  const selectedTagIds = new Set();
  const chatTagsById = new Map();
  const tagFilterState = { match: "any" };

  /* Constrói um SVG estático (markup fixo do bundle, nunca texto do usuário). */
  function svgNode(markup) {
    const template = document.createElement("template");
    template.innerHTML = markup;
    return template.content.firstElementChild;
  }

  function chatItems() {
    return chatList ? Array.from(chatList.querySelectorAll(".chat-item")) : [];
  }

  function visibleItems() {
    return chatItems().filter((item) => !item.classList.contains("hidden"));
  }

  function announceResults() {
    if (!resultsStatus) return;
    resultsStatus.textContent = chatItems().length + " de " + currentTotal + " " + listNoun + " exibidos.";
  }

  function updateProgress() {
    const shown = chatItems().length;
    if (progressEl) progressEl.textContent = "Mostrando " + shown + " de " + currentTotal + " " + listNoun;
    if (loadMoreBtn) loadMoreBtn.hidden = !hasMore;
  }

  function updateChips() {
    const allChip = filterChips.find((chip) => chip.getAttribute("data-filter") === "all");
    if (allChip) allChip.textContent = "Todos (" + (Number(counts.all) || 0) + ")";
  }

  function setBusy(busy) {
    if (sidebar) {
      if (busy) sidebar.setAttribute("aria-busy", "true");
      else sidebar.removeAttribute("aria-busy");
    }
    if (skeleton) skeleton.hidden = !busy;
    if (chatList) chatList.hidden = busy;
    if (footerEl) footerEl.hidden = busy;
  }

  /* ---------------- Skeleton ---------------- */

  function buildSkeletonItem() {
    const item = document.createElement("div");
    item.className = "chat-skeleton-item";
    const avatar = document.createElement("span");
    avatar.className = "skeleton-avatar";
    const lines = document.createElement("span");
    lines.className = "skeleton-lines";
    const name = document.createElement("span");
    name.className = "skeleton-line skeleton-line-name";
    const sub = document.createElement("span");
    sub.className = "skeleton-line skeleton-line-sub";
    lines.appendChild(name);
    lines.appendChild(sub);
    const icon = document.createElement("span");
    icon.className = "skeleton-icon";
    item.appendChild(avatar);
    item.appendChild(lines);
    item.appendChild(icon);
    return item;
  }

  let footerSkeleton = null;
  function showFooterSkeleton(show) {
    if (!footerEl) return;
    if (show) {
      if (!footerSkeleton) {
        footerSkeleton = document.createElement("div");
        footerSkeleton.className = "chat-skeleton-list chat-skeleton-footer";
        footerSkeleton.setAttribute("aria-hidden", "true");
        footerSkeleton.appendChild(buildSkeletonItem());
        footerSkeleton.appendChild(buildSkeletonItem());
        footerEl.insertBefore(footerSkeleton, footerEl.firstChild);
      }
      footerSkeleton.hidden = false;
    } else if (footerSkeleton) {
      footerSkeleton.hidden = true;
    }
  }

  /* ---------------- Chips de tags nas linhas ---------------- */

  function buildTagChipElement(tag) {
    const chip = document.createElement("span");
    const rawKey = tag && typeof tag.colorKey === "string" ? tag.colorKey : "slate";
    const key = rawKey === "custom" || Object.prototype.hasOwnProperty.call(TAG_COLORS, rawKey) ? rawKey : "slate";
    chip.className = "tag-chip chat-tag-chip tag-chip-" + key;
    const name = tag && tag.name != null ? String(tag.name) : "";
    chip.textContent = name;
    chip.title = name;
    const fallback = TAG_COLORS[key] || TAG_COLORS.slate;
    const bg = tag && typeof tag.bg === "string" && TAG_HEX_RE.test(tag.bg) ? tag.bg.toUpperCase() : fallback.bg;
    const fg = tag && typeof tag.fg === "string" && TAG_HEX_RE.test(tag.fg) ? tag.fg.toUpperCase() : fallback.fg;
    chip.style.backgroundColor = bg;
    chip.style.color = fg;
    return chip;
  }

  function buildChatTagsRow(tags) {
    if (!Array.isArray(tags) || tags.length === 0) return null;
    const row = document.createElement("span");
    row.className = "chat-tag-row";
    row.setAttribute("aria-label", "Tags: " + tags.map((tag) => (tag && tag.name != null ? String(tag.name) : "")).join(", "));
    tags.slice(0, 3).forEach((tag) => row.appendChild(buildTagChipElement(tag)));
    if (tags.length > 3) {
      const more = document.createElement("span");
      more.className = "chat-tag-more";
      more.textContent = "+" + (tags.length - 3);
      more.title = tags.slice(3).map((tag) => (tag && tag.name != null ? String(tag.name) : "")).join(", ");
      row.appendChild(more);
    }
    return row;
  }

  function parseJsonArrayAttr(element, attr) {
    try {
      const parsed = JSON.parse(element.getAttribute(attr) || "[]");
      return Array.isArray(parsed) ? parsed.map((value) => String(value)) : [];
    } catch {
      return [];
    }
  }

  function tagsForChatItem(element) {
    return parseJsonArrayAttr(element, "data-chat-tags");
  }

  function assistantTagsForChatItem(element) {
    return parseJsonArrayAttr(element, "data-chat-assistant-tags");
  }

  function setChatItemTags(item, tags) {
    const list = Array.isArray(tags) ? tags.filter((tag) => tag && typeof tag === "object") : [];
    const tagIds = list.map((tag) => String(tag.id || ""));
    const assistantTagIds = list
      .filter((tag) => tag.linkCreatedBy === "assistant")
      .map((tag) => String(tag.id || ""));
    item.setAttribute("data-chat-tags", JSON.stringify(tagIds));
    item.setAttribute("data-chat-assistant-tags", JSON.stringify(assistantTagIds));
    const chatId = item.getAttribute("data-chat-id") || "";
    if (chatId) chatTagsById.set(chatId, { tags: tagIds, assistantTags: assistantTagIds });
    const meta = item.querySelector(".chat-meta");
    if (!meta) return;
    const existing = meta.querySelector(".chat-tag-row");
    if (existing) existing.remove();
    const row = buildChatTagsRow(list);
    if (row) meta.appendChild(row);
  }

  /* ---------------- Renderização de itens (mesma estrutura do SSR) ---------------- */

  function buildChatItem(item) {
    const li = document.createElement("li");
    li.className = "chat-item";
    li.setAttribute("data-chat-id", item.id);
    li.setAttribute("data-chat-label", item.label);
    li.setAttribute("data-chat-group", item.isGroup ? "1" : "0");
    li.setAttribute("data-chat-perm", item.permission);
    const itemTags = Array.isArray(item.tags) ? item.tags : [];
    li.setAttribute(
      "data-chat-search",
      [
        item.label,
        item.showPhoneSubline ? item.maskedPhone : "",
        item.isGroup ? "grupo" : "individual",
        ...itemTags.map((tag) => (tag && tag.name != null ? String(tag.name) : "")),
      ].filter(Boolean).join(" ").toLowerCase(),
    );

    const row = document.createElement("label");
    row.className = "chat-row";
    row.title = "Selecionar " + item.label;

    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("data-chat-check", item.id);
    input.setAttribute("aria-label", "Selecionar " + item.label);
    input.checked = selectedIds.has(item.id);

    const avatar = document.createElement("span");
    avatar.className = "avatar avatar-" + item.colorIdx;
    avatar.setAttribute("aria-hidden", "true");
    avatar.appendChild(document.createTextNode(item.initials));
    if (item.isGroup) {
      const groupDot = document.createElement("span");
      groupDot.className = "avatar-group-dot";
      groupDot.appendChild(svgNode(STATIC_SVGS.users));
      avatar.appendChild(groupDot);
    }
    const avatarCheck = document.createElement("span");
    avatarCheck.className = "avatar-check";
    avatarCheck.setAttribute("aria-hidden", "true");
    avatarCheck.appendChild(svgNode(STATIC_SVGS.selectCheck));
    avatar.appendChild(avatarCheck);

    const meta = document.createElement("span");
    meta.className = "chat-meta";
    const topRow = document.createElement("span");
    topRow.className = "chat-top-row";
    const nameEl = document.createElement("span");
    nameEl.className = "chat-name";
    nameEl.textContent = item.label;
    topRow.appendChild(nameEl);
    if (item.iso) {
      const time = document.createElement("time");
      time.className = "chat-time";
      time.setAttribute("datetime", item.iso);
      time.textContent = item.shortTime;
      topRow.appendChild(time);
    } else {
      const time = document.createElement("span");
      time.className = "chat-time";
      time.textContent = "—";
      topRow.appendChild(time);
    }

    const subRow = document.createElement("span");
    subRow.className = "chat-sub-row";
    if (item.showPhoneSubline) {
      const phone = document.createElement("span");
      phone.className = "chat-phone";
      phone.textContent = item.maskedPhone;
      subRow.appendChild(phone);
    } else {
      const phone = document.createElement("span");
      phone.className = "chat-phone chat-phone-empty";
      phone.setAttribute("aria-hidden", "true");
      subRow.appendChild(phone);
    }

    const info = permIconFor(item.permission);
    const icon = document.createElement("span");
    icon.className = info.cls;
    icon.setAttribute("data-perm-icon-for", "");
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", info.label);
    icon.setAttribute("title", info.title);
    icon.appendChild(svgNode(info.svg));
    subRow.appendChild(icon);

    meta.appendChild(topRow);
    meta.appendChild(subRow);
    row.appendChild(input);
    row.appendChild(avatar);
    row.appendChild(meta);
    li.appendChild(row);
    setChatItemTags(li, itemTags);
    if (selectedIds.has(item.id)) li.classList.add("is-checked");
    return li;
  }

  function emptyState() {
    const li = document.createElement("li");
    li.className = "empty-state";
    const isGroups = scope === "grupos";
    const hasTagFilter = selectedTagIds.size > 0;
    const filtered = activeFilter !== "all" || Boolean(searchInput && searchInput.value && searchInput.value.trim());
    li.appendChild(svgNode(isGroups ? STATIC_SVGS.users : STATIC_SVGS.chat));
    const title = document.createElement("strong");
    const hint = document.createElement("span");
    hint.className = "small";
    if (hasTagFilter) {
      title.textContent = "Nenhuma conversa encontrada com essas tags.";
      hint.textContent = "Tente outras tags ou limpe o filtro.";
    } else if (filtered) {
      title.textContent = isGroups ? "Nenhum grupo encontrado" : "Nenhum contato encontrado";
      hint.textContent = "Tente outra busca ou outro filtro de permissão.";
    } else {
      title.textContent = isGroups ? "Nenhum grupo sincronizado" : "Nenhum contato sincronizado";
      hint.textContent = isGroups
        ? "Importando seus grupos — eles aparecem aqui em instantes."
        : "Importando suas conversas — elas aparecem aqui em instantes.";
    }
    li.appendChild(title);
    li.appendChild(hint);
    return li;
  }

  function replaceItems(items) {
    if (!chatList) return;
    chatList.textContent = "";
    if (items.length === 0) {
      chatList.appendChild(emptyState());
      return;
    }
    const fragment = document.createDocumentFragment();
    items.forEach((item) => fragment.appendChild(buildChatItem(item)));
    chatList.appendChild(fragment);
  }

  function appendItems(items) {
    if (!chatList) return;
    if (chatList.querySelector(".empty-state")) chatList.textContent = "";
    const existing = new Set(chatItems().map((el) => el.getAttribute("data-chat-id")));
    const fragment = document.createDocumentFragment();
    items.forEach((item) => {
      if (existing.has(item.id)) return;
      fragment.appendChild(buildChatItem(item));
    });
    chatList.appendChild(fragment);
  }

  /* ---------------- Busca paginada ---------------- */

  async function fetchPage(offset, append) {
    if (!chatList) return;
    if (requestController) requestController.abort();
    const controller = new AbortController();
    requestController = controller;
    loading = !append;
    loadingMore = append;
    if (append) showFooterSkeleton(true);
    else setBusy(true);

    const params = new URLSearchParams({
      tab: scope,
      filter: activeFilter,
      q: (searchInput && searchInput.value ? searchInput.value : "").trim(),
      limit: String(pageSize),
      offset: String(offset),
    });
    if (selectedTagIds.size > 0) {
      params.set("tags", Array.from(selectedTagIds).join(","));
      params.set("tags_match", tagFilterState.match);
    }

    try {
      const res = await fetch("/api/chats?" + params.toString(), {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error("Falha ao carregar " + listNoun);
      const data = await res.json();
      if (controller.signal.aborted) return;

      if (data.counts) counts = data.counts;
      currentTotal = Number(data.total) || 0;
      hasMore = Boolean(data.hasMore);
      nextOffset = Number(data.nextOffset) || 0;
      shell.setAttribute("data-panel-total", String(currentTotal));
      shell.setAttribute("data-panel-has-more", hasMore ? "true" : "false");
      shell.setAttribute("data-panel-next-offset", String(nextOffset));

      const items = Array.isArray(data.items) ? data.items : [];
      if (append) appendItems(items);
      else replaceItems(items);

      updateChips();
      updateProgress();
      syncBulkBar();
      announceResults();
    } catch (error) {
      if (!error || error.name !== "AbortError") {
        showToast("Não foi possível carregar os " + listNoun + ". Tente novamente.", true);
      }
    } finally {
      if (requestController === controller) {
        requestController = null;
        loading = false;
        loadingMore = false;
        showFooterSkeleton(false);
        setBusy(false);
      }
    }
  }

  async function loadNextPage() {
    if (loading || loadingMore || !hasMore) return;
    const offset = Number(shell.getAttribute("data-panel-next-offset"));
    await fetchPage(Number.isFinite(offset) ? offset : nextOffset, true);
  }

  if (searchInput) {
    searchInput.addEventListener("input", () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        fetchPage(0, false);
      }, 180);
    });
  }

  filterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const next = chip.getAttribute("data-filter") || "all";
      if (next === activeFilter) return;
      activeFilter = next;
      filterChips.forEach((item) => {
        const active = item === chip;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-pressed", active ? "true" : "false");
      });
      fetchPage(0, false);
    });
  });

  function updateTagFilterUi() {
    tagFilterChips.forEach((chip) => {
      const id = chip.getAttribute("data-tag-filter-id") || "";
      const active = selectedTagIds.has(id);
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", active ? "true" : "false");
    });
    tagMatchButtons.forEach((button) => {
      const active = (button.getAttribute("data-tag-match") || "any") === tagFilterState.match;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (tagFilterClear) tagFilterClear.disabled = selectedTagIds.size === 0;
  }

  function handleTagFilterChange() {
    updateTagFilterUi();
    if (selectedIds.size > 0) {
      clearSelection();
      if (tagFilterStatus) tagFilterStatus.textContent = "Seleção limpa porque o filtro mudou.";
    } else if (tagFilterStatus) {
      tagFilterStatus.textContent = "";
    }
    fetchPage(0, false);
  }

  tagFilterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const id = chip.getAttribute("data-tag-filter-id") || "";
      if (!id) return;
      if (selectedTagIds.has(id)) selectedTagIds.delete(id);
      else selectedTagIds.add(id);
      handleTagFilterChange();
    });
  });

  tagMatchButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.getAttribute("data-tag-match") === "all" ? "all" : "any";
      if (next === tagFilterState.match) return;
      tagFilterState.match = next;
      if (selectedTagIds.size > 0) handleTagFilterChange();
      else updateTagFilterUi();
    });
  });

  if (tagFilterClear) {
    tagFilterClear.addEventListener("click", () => {
      if (selectedTagIds.size === 0) return;
      selectedTagIds.clear();
      handleTagFilterChange();
    });
  }
  updateTagFilterUi();

  if (loadMoreBtn) loadMoreBtn.addEventListener("click", () => { void loadNextPage(); });

  if (footerEl && typeof IntersectionObserver === "function") {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting && hasMore && !loading && !loadingMore) void loadNextPage();
      });
    }, { rootMargin: "160px" });
    observer.observe(footerEl);
  }

  function updateSummaryDom(summary) {
    if (!summary) return;
    const readEl = document.getElementById("stat-read");
    const replyEl = document.getElementById("stat-reply");
    const blockedEl = document.getElementById("stat-blocked");
    if (readEl) readEl.textContent = String((summary.readOnlyChats || 0) + (summary.replyChats || 0));
    if (replyEl) replyEl.textContent = String(summary.replyChats || 0);
    if (blockedEl) blockedEl.textContent = String(summary.blockedChats || 0);
  }

  function applyLocalPermission(chatId, permission) {
    const item = chatItems().find((el) => el.getAttribute("data-chat-id") === chatId);
    if (!item) return null;
    item.setAttribute("data-chat-perm", permission);
    const iconEl = item.querySelector("[data-perm-icon-for]");
    if (iconEl) {
      const next = permIconFor(permission);
      iconEl.className = next.cls;
      iconEl.setAttribute("aria-label", next.label);
      iconEl.setAttribute("title", next.title);
      iconEl.textContent = "";
      iconEl.appendChild(svgNode(next.svg));
    }
    return item;
  }

  /* ---------------- Seleção múltipla (estilo WhatsApp) ---------------- */

  const bulkBar = document.getElementById("bulk-bar");
  const bulkCount = document.getElementById("bulk-count");
  const bulkTagsSheet = document.querySelector("[data-bulk-tags-sheet]");
  const bulkTagsApply = bulkTagsSheet ? bulkTagsSheet.querySelector("[data-bulk-tags-apply]") : null;
  const bulkTagsTooMany = bulkTagsSheet ? bulkTagsSheet.querySelector("[data-bulk-tags-too-many]") : null;
  const bulkTagsStatusEl = bulkTagsSheet ? bulkTagsSheet.querySelector("[data-bulk-tags-status]") : null;
  const bulkTagsErrorEl = bulkTagsSheet ? bulkTagsSheet.querySelector("[data-bulk-tags-error]") : null;
  const bulkTagsSummary = bulkTagsSheet ? bulkTagsSheet.querySelector("[data-bulk-tags-summary]") : null;
  const bulkTagsRows = bulkTagsSheet ? Array.from(bulkTagsSheet.querySelectorAll("[data-bulk-tag-row]")) : [];
  let bulkTagsLastOpener = null;
  const checks = () => Array.from(document.querySelectorAll("[data-chat-check]"));
  const itemOf = (input) => input.closest(".chat-item");
  let bulkBusy = false;

  function syncBulkBar() {
    if (!bulkBar) return;
    const selected = Array.from(selectedIds);
    const count = selected.length;
    checks().forEach((check) => {
      const id = check.getAttribute("data-chat-check") || "";
      check.checked = selectedIds.has(id);
      itemOf(check)?.classList.toggle("is-checked", check.checked);
    });
    shell.classList.toggle("has-selection", count > 0);
    bulkBar.hidden = count === 0;
    const actionHint = document.getElementById("chat-selection-action-hint");
    if (actionHint) actionHint.hidden = count === 0;
    if (bulkCount) {
      bulkCount.textContent = String(count);
      bulkCount.setAttribute("aria-label", count === 1 ? "1 selecionado" : count + " selecionados");
    }
    const visibleBtn = bulkBar.querySelector("[data-bulk-visible]");
    const replyBtn = bulkBar.querySelector('[data-bulk-action="reply"]');
    if (replyBtn) {
      replyBtn.disabled = count === 0;
      const replyTitle = selected.length === 1
        ? "Ler e enviar (liberar envio neste " + (scope === "grupos" ? "grupo" : "contato") + ")"
        : "Ler e enviar (liberar envio nos selecionados)";
      replyBtn.setAttribute("title", replyTitle);
      replyBtn.setAttribute("aria-label", "Ler e enviar");
    }
    if (visibleBtn) {
      const visible = visibleItems().map((item) => item.querySelector("[data-chat-check]")).filter(Boolean);
      const allVisibleSelected = visible.length > 0 && visible.every((check) => selectedIds.has(check.getAttribute("data-chat-check")));
      const visibleLabel = allVisibleSelected ? "Desmarcar visíveis" : "Selecionar visíveis";
      visibleBtn.setAttribute("aria-label", visibleLabel);
      visibleBtn.setAttribute("title", visibleLabel);
      visibleBtn.classList.toggle("is-active", allVisibleSelected);
      visibleBtn.setAttribute("aria-pressed", allVisibleSelected ? "true" : "false");
    }
    if (bulkTagsSheet && !bulkTagsSheet.hidden) refreshBulkTagsSheet();
  }

  function clearSelection() {
    selectedIds.clear();
    syncBulkBar();
  }

  if (bulkBar) {
    document.addEventListener("change", (event) => {
      const target = event.target;
      if (!target || !target.matches || !target.matches("[data-chat-check]")) return;
      const id = target.getAttribute("data-chat-check") || "";
      if (target.checked) selectedIds.add(id);
      else selectedIds.delete(id);
      syncBulkBar();
    });

    bulkBar.querySelector("[data-bulk-clear]")?.addEventListener("click", () => {
      clearSelection();
      checks()[0]?.focus();
    });

    bulkBar.querySelector("[data-bulk-visible]")?.addEventListener("click", () => {
      const visible = visibleItems().map((item) => item.querySelector("[data-chat-check]")).filter(Boolean);
      const allVisibleSelected = visible.length > 0 && visible.every((check) => selectedIds.has(check.getAttribute("data-chat-check")));
      visible.forEach((check) => {
        const id = check.getAttribute("data-chat-check") || "";
        if (allVisibleSelected) selectedIds.delete(id);
        else selectedIds.add(id);
      });
      syncBulkBar();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || selectedIds.size === 0 || bulkBusy) return;
      if (bulkTagsSheet && !bulkTagsSheet.hidden) return;
      if (settingsModal && !settingsModal.hidden) return;
      if (modal && !modal.hidden) return;
      clearSelection();
    });

    bulkBar.querySelectorAll("[data-bulk-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const permission = btn.getAttribute("data-bulk-action") || "";
        if (permission !== "blocked" && permission !== "read" && permission !== "reply") return;
        const ids = Array.from(selectedIds);
        if (ids.length === 0 || bulkBusy) return;
        const previous = new Map(ids.map((id) => {
          const item = chatItems().find((el) => el.getAttribute("data-chat-id") === id);
          return [id, item?.getAttribute("data-chat-perm") || "blocked"];
        }));
        bulkBusy = true;
        bulkBar.setAttribute("aria-busy", "true");
        ids.forEach((id) => applyLocalPermission(id, permission));
        try {
          const res = await fetch("/api/chats/bulk-permission", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ chats: ids, permission, tab: scope }),
          });
          if (!res.ok) throw new Error("Falha ao salvar");
          const data = await res.json();
          updateSummaryDom(data.summary);
          if (data.counts) {
            counts = data.counts;
            updateChips();
          }
          const n = Number(data.updated || 0);
          const verb = permission === "reply"
            ? "em ler e enviar"
            : permission === "read"
              ? "em só leitura"
              : (n === 1 ? "bloqueado" : "bloqueados");
          const single = scope === "grupos" ? "1 grupo " : "1 contato ";
          showToast((n === 1 ? single : n + " " + listNoun + " ") + verb + ".");
          clearSelection();
          // Com filtro ativo, a conversa pode ter saído do filtro: recarrega a página.
          if (activeFilter !== "all") await fetchPage(0, false);
        } catch {
          previous.forEach((perm, id) => applyLocalPermission(id, perm));
          showToast("Não foi possível atualizar os " + listNoun + " selecionados. Tente novamente.", true);
        } finally {
          bulkBusy = false;
          bulkBar.removeAttribute("aria-busy");
          syncBulkBar();
        }
      });
    });
  }

  /* ---------------- Atribuição de tags em massa ---------------- */

  const BULK_TAGS_MAX = 50;
  const BULK_TAGS_TOO_MANY_TEXT = "Envie no máximo 50 conversas por vez.";

  function setBulkTagsFeedback(kind, message) {
    const target = kind === "status" ? bulkTagsStatusEl : kind === "error" ? bulkTagsErrorEl : null;
    if (bulkTagsStatusEl) {
      bulkTagsStatusEl.textContent = kind === "status" ? message : "";
      bulkTagsStatusEl.hidden = kind !== "status" || !message;
    }
    if (bulkTagsErrorEl) {
      bulkTagsErrorEl.textContent = kind === "error" ? message : "";
      bulkTagsErrorEl.hidden = kind !== "error" || !message;
    }
    if (target && message) target.scrollIntoView({ block: "nearest" });
  }

  function setBulkTagMode(row, mode) {
    const value = mode === "add" || mode === "remove" ? mode : "keep";
    row.dataset.bulkTagMode = value;
    row.querySelectorAll("[data-bulk-tag-mode]").forEach((button) => {
      const active = button.getAttribute("data-bulk-tag-mode") === value;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function refreshBulkTagsSheet() {
    if (!bulkTagsSheet) return;
    const selectedList = Array.from(selectedIds);
    const selectedEntries = selectedList.map((id) => chatTagsById.get(id));
    const count = selectedList.length;
    if (bulkTagsSummary) {
      bulkTagsSummary.textContent = count === 0
        ? "Nenhuma conversa selecionada."
        : count === 1
          ? "1 conversa selecionada."
          : count + " conversas selecionadas.";
    }
    const tooMany = count > BULK_TAGS_MAX;
    if (bulkTagsTooMany) {
      bulkTagsTooMany.textContent = BULK_TAGS_TOO_MANY_TEXT;
      bulkTagsTooMany.hidden = !tooMany;
    }
    if (bulkTagsApply) bulkTagsApply.disabled = tooMany || count === 0;
    bulkTagsRows.forEach((row) => {
      const tagId = row.getAttribute("data-tag-id") || "";
      const inChats = selectedEntries.filter((entry) => entry && entry.tags.includes(tagId)).length;
      const stateEl = row.querySelector("[data-bulk-tag-state]");
      if (stateEl) {
        stateEl.textContent = count === 0
          ? ""
          : inChats === count
            ? "Em todas as conversas selecionadas"
            : inChats > 0
              ? "Em algumas conversas selecionadas"
              : "Não está nas conversas selecionadas";
      }
      const assistantEl = row.querySelector("[data-bulk-tag-assistant]");
      if (assistantEl) {
        const linkAssistant = selectedEntries.some((entry) => entry && entry.assistantTags.includes(tagId));
        const tagAssistant = row.getAttribute("data-tag-created-by") === "assistant";
        assistantEl.textContent = linkAssistant
          ? "Vínculo criado pelo assistente"
          : tagAssistant
            ? "Criada pelo assistente"
            : "";
        assistantEl.hidden = !linkAssistant && !tagAssistant;
      }
    });
  }

  function closeBulkTagsSheet(restoreFocus = true) {
    if (!bulkTagsSheet || bulkTagsSheet.hidden) return;
    bulkTagsSheet.hidden = true;
    bulkTagsSheet.classList.remove("is-open");
    if (restoreFocus && bulkTagsLastOpener && typeof bulkTagsLastOpener.focus === "function") {
      bulkTagsLastOpener.focus();
    }
  }

  function openBulkTagsSheet(opener) {
    if (!bulkTagsSheet) return;
    document.dispatchEvent(new window.Event("zapiro:close-tooltips"));
    bulkTagsLastOpener = opener || (bulkBar ? bulkBar.querySelector("[data-bulk-tags]") : null);
    setBulkTagsFeedback("", "");
    bulkTagsRows.forEach((row) => setBulkTagMode(row, "keep"));
    bulkTagsSheet.hidden = false;
    bulkTagsSheet.classList.add("is-open");
    refreshBulkTagsSheet();
    const focusTarget = bulkTagsSheet.querySelector("[data-bulk-tags-close]") || bulkTagsApply;
    if (focusTarget && typeof focusTarget.focus === "function") {
      try { focusTarget.focus({ preventScroll: true }); } catch { focusTarget.focus(); }
    }
  }

  if (bulkBar) {
    bulkBar.querySelector("[data-bulk-tags]")?.addEventListener("click", (event) => {
      event.preventDefault();
      openBulkTagsSheet(event.currentTarget);
    });
  }

  if (bulkTagsSheet) {
    bulkTagsSheet.querySelectorAll("[data-bulk-tags-close]").forEach((button) => {
      button.addEventListener("click", () => closeBulkTagsSheet());
    });

    bulkTagsRows.forEach((row) => {
      row.querySelectorAll("[data-bulk-tag-mode]").forEach((button) => {
        button.addEventListener("click", () => {
          setBulkTagMode(row, button.getAttribute("data-bulk-tag-mode") || "keep");
        });
      });
    });

    const createTagButton = bulkTagsSheet.querySelector("[data-bulk-tags-new]");
    if (createTagButton) {
      createTagButton.addEventListener("click", () => {
        const tagsById = {};
        selectedIds.forEach((id) => {
          const entry = chatTagsById.get(id);
          tagsById[id] = {
            tags: entry ? Array.from(entry.tags) : [],
            assistantTags: entry ? Array.from(entry.assistantTags) : [],
          };
        });
        try {
          window.sessionStorage.setItem("zapiro.bulkTagsDraft", JSON.stringify({ ids: Array.from(selectedIds), tagsById }));
        } catch {
          // Armazenamento bloqueado: segue sem preservar a seleção.
        }
        closeBulkTagsSheet(false);
        const newButton = document.querySelector("#chat-tags [data-tag-new]");
        if (newButton) {
          newButton.click();
          newButton.scrollIntoView({ block: "nearest" });
        }
      });
    }

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || bulkTagsSheet.hidden) return;
      event.preventDefault();
      closeBulkTagsSheet();
    });

    if (bulkTagsApply) {
      bulkTagsApply.addEventListener("click", async () => {
        const ids = Array.from(selectedIds);
        if (ids.length === 0 || bulkTagsSheet.getAttribute("aria-busy") === "true") return;
        if (ids.length > BULK_TAGS_MAX) {
          if (bulkTagsTooMany) {
            bulkTagsTooMany.textContent = BULK_TAGS_TOO_MANY_TEXT;
            bulkTagsTooMany.hidden = false;
          }
          if (bulkTagsApply) bulkTagsApply.disabled = true;
          return;
        }
        const add = [];
        const remove = [];
        bulkTagsRows.forEach((row) => {
          const mode = row.dataset.bulkTagMode || "keep";
          const tagId = row.getAttribute("data-tag-id") || "";
          if (!tagId) return;
          if (mode === "add") add.push(tagId);
          else if (mode === "remove") remove.push(tagId);
        });
        if (add.length === 0 && remove.length === 0) {
          setBulkTagsFeedback("error", "Informe tags para adicionar ou remover.");
          return;
        }
        bulkTagsSheet.setAttribute("aria-busy", "true");
        if (bulkTagsApply) bulkTagsApply.disabled = true;
        setBulkTagsFeedback("", "");
        try {
          const res = await fetch("/api/chats/tags", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ chats: ids, add, remove }),
          });
          if (res.status === 401) {
            const destination = scope === "grupos"
              ? "/?tab=grupos&notice=tags_session_renewed#chat-tags"
              : "/?tab=conversas&notice=tags_session_renewed#chat-tags";
            window.location.assign("/login?next=" + encodeURIComponent(destination));
            return;
          }
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(
              data && typeof data.error === "string"
                ? data.error
                : "Não foi possível atualizar as tags agora. Tente novamente em instantes.",
            );
          }
          const updatedCount = Number(data.updated || 0);
          const message = typeof data.message === "string" && data.message
            ? data.message
            : "Tags atualizadas em " + updatedCount + " conversa(s).";
          const hasTextQuery = Boolean(searchInput && searchInput.value && searchInput.value.trim());
          if (selectedTagIds.size > 0 || hasTextQuery) {
            clearSelection();
            await fetchPage(0, false);
          } else if (Array.isArray(data.chats)) {
            data.chats.forEach((update) => {
              if (!update || typeof update.id !== "string") return;
              const item = chatItems().find((el) => el.getAttribute("data-chat-id") === update.id);
              if (item) setChatItemTags(item, update.tags);
            });
          }
          setBulkTagsFeedback("status", message);
          bulkTagsRows.forEach((row) => setBulkTagMode(row, "keep"));
          refreshBulkTagsSheet();
        } catch (error) {
          setBulkTagsFeedback(
            "error",
            error instanceof Error
              ? error.message
              : "Não foi possível atualizar as tags agora. Tente novamente em instantes.",
          );
        } finally {
          bulkTagsSheet.removeAttribute("aria-busy");
          if (bulkTagsApply) bulkTagsApply.disabled = selectedIds.size > BULK_TAGS_MAX || selectedIds.size === 0;
        }
      });
    }
  }

  function readBulkTagsDraft() {
    let raw;
    try {
      raw = window.sessionStorage.getItem("zapiro.bulkTagsDraft");
      window.sessionStorage.removeItem("zapiro.bulkTagsDraft");
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function restoreBulkTagsDraft() {
    const draft = readBulkTagsDraft();
    if (!draft) return;
    const ids = [];
    const seen = new Set();
    const rawIds = Array.isArray(draft.ids) ? draft.ids : [];
    for (const value of rawIds) {
      if (typeof value !== "string" || !value.trim() || seen.has(value)) continue;
      seen.add(value);
      ids.push(value);
    }
    if (ids.length === 0) return;
    const notice = new URLSearchParams(window.location.search).get("notice");
    if (notice === "tags_session_renewed") return;
    const tagsById = draft.tagsById && typeof draft.tagsById === "object" && !Array.isArray(draft.tagsById)
      ? draft.tagsById
      : {};
    ids.forEach((id) => {
      selectedIds.add(id);
      const entry = Object.prototype.hasOwnProperty.call(tagsById, id) ? tagsById[id] : null;
      if (!entry || typeof entry !== "object") return;
      const tags = Array.isArray(entry.tags)
        ? entry.tags.filter((tagId) => typeof tagId === "string" && tagId)
        : [];
      const assistantTags = Array.isArray(entry.assistantTags)
        ? entry.assistantTags.filter((tagId) => typeof tagId === "string" && tagId)
        : [];
      chatTagsById.set(id, { tags, assistantTags });
    });
    syncBulkBar();
    if (notice === "tag_created") openBulkTagsSheet();
  }

  /* ---------------- Sincronização em segundo plano ---------------- */

  function updateConnPill(phoneMasked) {
    const pill = document.querySelector(".conn-pill");
    if (!pill) return;
    const label = Array.from(pill.querySelectorAll("span")).find(
      (span) => !span.classList.contains("status-dot") && !span.classList.contains("sr-only"),
    );
    if (label) label.textContent = phoneMasked;
  }

  function setSyncBanner(visible, text) {
    if (!syncBanner) return;
    if (text && syncBannerText) syncBannerText.textContent = text;
    syncBanner.hidden = !visible;
    syncBanner.classList.toggle("hidden", !visible);
  }

  function clearJustConnectedParam() {
    if (!justConnected) return;
    const current = new window.URL(window.location.href);
    if (!current.searchParams.has("just_connected")) return;
    current.searchParams.delete("just_connected");
    const next = current.pathname + (current.search ? current.search : "") + current.hash;
    window.history.replaceState(window.history.state, "", next);
  }

  function scopeAllFromCounts(payload) {
    if (!payload) return null;
    const raw = scope === "grupos" ? payload.grupos : payload.conversas;
    if (raw && typeof raw === "object") {
      const value = Number(raw.all);
      return Number.isFinite(value) ? value : null;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  function applySyncData(data) {
    if (!data) return false;
    if (data.phoneMasked) updateConnPill(String(data.phoneMasked));
    const nextAll = scopeAllFromCounts(data.counts);
    if (nextAll === null) return false;
    const changed = Number(counts.all) !== nextAll;
    counts = { ...counts, all: nextAll };
    updateChips();
    return changed;
  }

  function idleOnFirstPage() {
    return !loading && !requestController && !bulkBusy
      && selectedIds.size === 0 && activeFilter === "all" && selectedTagIds.size === 0
      && !(searchInput && searchInput.value ? searchInput.value : "").trim()
      && nextOffset <= pageSize;
  }

  async function runBackgroundSync(options = {}) {
    const forced = options.force === true;
    if (syncIndicator) syncIndicator.hidden = false;
    setSyncBanner(true, justConnected ? JUST_CONNECTED_TEXT : SYNCING_TEXT);
    try {
      const res = await fetch(forced ? "/api/chats/sync?force=1" : "/api/chats/sync", {
        method: "POST",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) {
        setSyncBanner(false);
        return;
      }
      const data = await res.json();
      const changed = applySyncData(data);
      // Nomes resolvidos podem mudar sem alterar a contagem: atualiza a página 0
      // sempre que o sync concluiu e o usuário está parado na primeira página.
      if ((data.synced || changed) && idleOnFirstPage()) await fetchPage(0, false);

      const emptyAfterConnect = !forced && justConnected && Number(counts.all) === 0;
      if (emptyAfterConnect && !followUpSyncDone) {
        // Uma única repetição forçada: o WuzAPI pode levar alguns segundos para
        // expor contatos/grupos logo após a conexão. O banner permanece visível
        // até essa rodada terminar (ou até a lista deixar de estar vazia).
        setSyncBanner(true, JUST_CONNECTED_TEXT);
        if (!followUpSyncScheduled) {
          followUpSyncScheduled = true;
          window.setTimeout(() => {
            followUpSyncDone = true;
            void runBackgroundSync({ force: true });
          }, 5000);
        }
        return;
      }
      setSyncBanner(false);
      clearJustConnectedParam();
    } catch {
      // silencioso: a sincronização é best-effort
      setSyncBanner(false);
      if (forced) clearJustConnectedParam();
    } finally {
      if (syncIndicator) syncIndicator.hidden = true;
    }
  }

  async function forceRefresh() {
    if (refreshBusy) return;
    refreshBusy = true;
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.classList.add("is-busy");
      refreshBtn.setAttribute("aria-busy", "true");
    }
    setSyncBanner(true, SYNCING_TEXT);
    if (syncIndicator) syncIndicator.hidden = false;
    try {
      const res = await fetch("/api/chats/sync?force=1", {
        method: "POST",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (!res.ok) throw new Error("sync failed");
      const data = await res.json();
      applySyncData(data);
    } catch {
      showToast("Não foi possível atualizar agora. Tente novamente.", true);
    } finally {
      refreshBusy = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.classList.remove("is-busy");
        refreshBtn.removeAttribute("aria-busy");
      }
      if (syncIndicator) syncIndicator.hidden = true;
      // Sempre recarrega a primeira página: novos contatos, chats e nomes
      // resolvidos aparecem imediatamente mesmo sem mudar a contagem.
      await fetchPage(0, false);
      setSyncBanner(false);
      clearJustConnectedParam();
    }
  }

  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      void forceRefresh();
    });
  }

  chatItems().forEach((item) => {
    const id = item.getAttribute("data-chat-id") || "";
    if (!id) return;
    chatTagsById.set(id, {
      tags: tagsForChatItem(item),
      assistantTags: assistantTagsForChatItem(item),
    });
  });
  restoreBulkTagsDraft();
  syncBulkBar();
  updateProgress();
  announceResults();
  if (justConnected) setSyncBanner(true, JUST_CONNECTED_TEXT);
  void runBackgroundSync();
})();

/* ---------------- Avisos fecháveis do painel ---------------- */
(() => {
  const KEYS = ["permissionsIntro", "connectAssistantCta"];

  function dismissedAttr(key) {
    return "data-dismissed-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
  }

  function storageKey(key) {
    return "zapiro.dismissed." + key;
  }

  function isDismissed(key) {
    try {
      return window.localStorage.getItem(storageKey(key)) === "1";
    } catch {
      return false;
    }
  }

  function applyDismissed() {
    KEYS.forEach((key) => {
      if (isDismissed(key)) document.documentElement.setAttribute(dismissedAttr(key), "");
    });
  }

  document.addEventListener("click", (event) => {
    const btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-dismiss-notice]") : null;
    if (!btn) return;
    const key = btn.getAttribute("data-dismiss-notice") || "";
    if (!KEYS.includes(key)) return;
    event.preventDefault();
    try {
      window.localStorage.setItem(storageKey(key), "1");
    } catch {
      // Armazenamento bloqueado: fecha só nesta visita.
    }
    document.documentElement.setAttribute(dismissedAttr(key), "");
    // O botão some junto com o aviso; move o foco para algo útil.
    const next = key === "permissionsIntro"
      ? document.getElementById("chat-search")
      : document.querySelector(".next-step-banner-wrap + * input, .next-step-banner-wrap + * button");
    if (next && typeof next.focus === "function") next.focus({ preventScroll: true });
  });

  // Voltar/avançar do navegador pode restaurar a página do bfcache.
  window.addEventListener("pageshow", applyDismissed);
  applyDismissed();
  /* ---------------- Popover do status do número conectado ---------------- */

  const connStatus = document.querySelector("[data-conn-status]");
  const connToggle = connStatus ? connStatus.querySelector("[data-conn-status-toggle]") : null;
  const connPopover = document.getElementById("conn-status-popover");
  if (connStatus && connToggle && connPopover) {
    const connClose = connPopover.querySelector("[data-conn-status-close]");
    const placeConnPopover = () => {
      const rect = connToggle.getBoundingClientRect();
      connPopover.style.setProperty("--conn-popover-top", Math.round(rect.bottom + 8) + "px");
      // Desktop: se ancorado à esquerda da pílula passar da borda direita, alinha pela direita.
      connPopover.style.left = "";
      connPopover.style.right = "";
      if (window.innerWidth > 760) {
        const width = connPopover.offsetWidth;
        if (rect.left + width > window.innerWidth - 12) {
          connPopover.style.left = "auto";
          connPopover.style.right = "0";
        }
      }
    };
    const isConnOpen = () => !connPopover.hidden;
    const openConnPopover = () => {
      connPopover.hidden = false;
      connToggle.setAttribute("aria-expanded", "true");
      placeConnPopover();
      if (connClose && typeof connClose.focus === "function") connClose.focus();
    };
    const closeConnPopover = (restoreFocus) => {
      if (!isConnOpen()) return;
      connPopover.hidden = true;
      connToggle.setAttribute("aria-expanded", "false");
      if (restoreFocus) connToggle.focus();
    };
    connToggle.addEventListener("click", () => {
      if (isConnOpen()) closeConnPopover(false);
      else openConnPopover();
    });
    if (connClose) connClose.addEventListener("click", () => closeConnPopover(true));
    document.addEventListener("click", (event) => {
      if (!isConnOpen()) return;
      const target = event.target;
      if (target instanceof window.Node && connStatus.contains(target)) return;
      // O modal de confirmação do "Desconectar" fica fora do popover; não fecha ao interagir com ele.
      const confirmModal = document.getElementById("confirm-modal");
      if (confirmModal && target instanceof window.Node && confirmModal.contains(target)) return;
      closeConnPopover(false);
    });
    document.addEventListener("keydown", (event) => {
      if (!isConnOpen() || event.key !== "Escape") return;
      const confirmModal = document.getElementById("confirm-modal");
      if (confirmModal && !confirmModal.hidden) return;
      event.preventDefault();
      closeConnPopover(true);
    });
    window.addEventListener("resize", () => {
      if (isConnOpen()) placeConnPopover();
    });
  }

})();

/* ---------------- Tooltip explicativo do "Sincronizar histórico" (Privacidade) ---------------- */
(() => {
  const ROOT_SELECTOR = "[data-sync-history-tooltip]";
  const TRIGGER_SELECTOR = "[data-sync-history-tooltip-trigger]";
  const ACTION_TRIGGER_SELECTOR = "[data-sync-history-tooltip-action-trigger]";
  const ANY_TRIGGER_SELECTOR = `${TRIGGER_SELECTOR}, ${ACTION_TRIGGER_SELECTOR}`;
  const PANEL_SELECTOR = "[data-sync-history-tooltip-panel]";
  const CLOSE_DELAY_MS = 180;
  const LONG_PRESS_MS = 500;

  const states = new WeakMap();
  let activeRoot = null;
  let lastPointerType = "";

  const isElement = (value) => value instanceof Element;
  const isCoarsePointer = () => {
    try {
      return window.matchMedia("(hover: none), (pointer: coarse)").matches;
    } catch {
      return false;
    }
  };
  const isFocusVisible = (el) => {
    try {
      return el.matches(":focus-visible");
    } catch {
      return true;
    }
  };
  const rootFromNode = (node) => {
    if (isElement(node)) return node.closest(ROOT_SELECTOR);
    if (node && node.parentElement instanceof Element) return node.parentElement.closest(ROOT_SELECTOR);
    return null;
  };
  const triggerFor = (root) => root.querySelector(ANY_TRIGGER_SELECTOR);
  const panelFor = (root) => root.querySelector(PANEL_SELECTOR);
  const isInfoTrigger = (trigger) => Boolean(trigger && trigger.matches(TRIGGER_SELECTOR));
  const stateFor = (root) => {
    let state = states.get(root);
    if (!state) {
      state = {
        pinned: false,
        hovered: false,
        focused: false,
        closeTimer: null,
        longPressTimer: null,
        suppressClick: false,
      };
      states.set(root, state);
    }
    return state;
  };
  const clearCloseTimer = (state) => {
    if (state.closeTimer) {
      window.clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
  };
  const clearLongPressTimer = (state) => {
    if (state.longPressTimer) {
      window.clearTimeout(state.longPressTimer);
      state.longPressTimer = null;
    }
  };
  const isOpen = (root) => {
    const panel = panelFor(root);
    return Boolean(panel && !panel.hidden);
  };
  const placeTooltip = (trigger, panel) => {
    if (!trigger.isConnected || !panel.isConnected) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    const top = Math.round(rect.bottom + 8);
    if (viewportWidth <= 760) {
      panel.style.removeProperty("--sync-tooltip-left");
      panel.style.setProperty(
        "--sync-tooltip-top",
        Math.round(Math.max(12, Math.min(top, viewportHeight - 120))) + "px",
      );
      return;
    }
    const width = panel.offsetWidth || Math.min(360, Math.max(240, viewportWidth - 24));
    let left = rect.left;
    if (left + width > viewportWidth - 12) left = rect.right - width;
    left = Math.max(12, Math.min(left, Math.max(12, viewportWidth - width - 12)));
    panel.style.setProperty("--sync-tooltip-left", Math.round(left) + "px");
    panel.style.setProperty(
      "--sync-tooltip-top",
      Math.round(Math.max(12, Math.min(top, viewportHeight - 12))) + "px",
    );
  };
  const setOpen = (root, open) => {
    const trigger = triggerFor(root);
    const panel = panelFor(root);
    if (!trigger || !panel) return;
    panel.hidden = !open;
    if (isInfoTrigger(trigger)) trigger.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) placeTooltip(trigger, panel);
  };
  const closeTooltip = (root, restoreFocus) => {
    if (!root) return;
    const state = stateFor(root);
    clearCloseTimer(state);
    clearLongPressTimer(state);
    state.pinned = false;
    state.hovered = false;
    state.focused = false;
    if (root.isConnected) setOpen(root, false);
    if (activeRoot === root) activeRoot = null;
    if (restoreFocus && root.isConnected) {
      const trigger = triggerFor(root);
      if (trigger && typeof trigger.focus === "function") trigger.focus();
    }
  };
  const openTooltip = (root) => {
    if (!root || !root.isConnected) return;
    if (activeRoot && activeRoot !== root && activeRoot.isConnected) closeTooltip(activeRoot, false);
    activeRoot = root;
    setOpen(root, true);
  };
  const scheduleClose = (root) => {
    const state = stateFor(root);
    if (state.pinned || state.hovered || state.focused) return;
    clearCloseTimer(state);
    state.closeTimer = window.setTimeout(() => {
      state.closeTimer = null;
      if (!state.pinned && !state.hovered && !state.focused) closeTooltip(root, false);
    }, CLOSE_DELAY_MS);
  };

  const actionTriggerFromNode = (node) => {
    if (!isElement(node)) return null;
    return node.closest(ACTION_TRIGGER_SELECTOR);
  };
  const endActionPress = (event) => {
    const trigger = actionTriggerFromNode(event.target);
    if (!trigger) return;
    const root = rootFromNode(trigger);
    if (!root) return;
    const state = stateFor(root);
    clearLongPressTimer(state);
    if (event.type === "pointercancel") state.suppressClick = false;
  };

  document.addEventListener("pointerdown", (event) => {
    lastPointerType = event.pointerType || "mouse";
    const trigger = actionTriggerFromNode(event.target);
    if (!trigger) return;
    const root = rootFromNode(trigger);
    if (!root) return;
    const state = stateFor(root);
    state.suppressClick = false;
    if (event.pointerType !== "touch") return;
    // Toque normal mostra o tooltip na hora, sem impedir nem atrasar a ação.
    clearCloseTimer(state);
    openTooltip(root);
    clearLongPressTimer(state);
    state.longPressTimer = window.setTimeout(() => {
      state.longPressTimer = null;
      state.suppressClick = true;
    }, LONG_PRESS_MS);
  }, true);
  document.addEventListener("pointerup", endActionPress, true);
  document.addEventListener("pointercancel", endActionPress, true);

  // Toque longo cancela o clique seguinte (não salva, não testa, não abre confirmação).
  document.addEventListener("click", (event) => {
    const trigger = actionTriggerFromNode(event.target);
    if (!trigger) return;
    const root = rootFromNode(trigger);
    if (!root) return;
    const state = stateFor(root);
    if (event.detail === 0) {
      state.suppressClick = false;
      return;
    }
    if (!state.suppressClick) return;
    state.suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  // Evita o menu de contexto nativo no toque longo apenas nos botões de ação do webhook.
  document.addEventListener("contextmenu", (event) => {
    const target = event.target;
    if (!isElement(target) || !target.closest(".outbound-webhook-icon-btn")) return;
    event.preventDefault();
  });

  const handlePointerOver = (event) => {
    if (event.pointerType === "touch") return;
    const root = rootFromNode(event.target);
    if (!root) return;
    const state = stateFor(root);
    clearCloseTimer(state);
    state.hovered = true;
    if (!isOpen(root) || activeRoot !== root) openTooltip(root);
  };
  const handlePointerOut = (event) => {
    if (event.pointerType === "touch") return;
    const root = rootFromNode(event.target);
    if (!root) return;
    const related = event.relatedTarget;
    if (related instanceof Node && root.contains(related)) return;
    const state = stateFor(root);
    state.hovered = false;
    if (!state.pinned && !state.focused) scheduleClose(root);
  };
  document.addEventListener("pointerover", handlePointerOver);
  document.addEventListener("pointerout", handlePointerOut);
  // Fallback para navegadores/eventos sintéticos que só disparam mouseover/mouseout.
  document.addEventListener("mouseover", (event) => {
    if (lastPointerType === "touch" || isCoarsePointer()) return;
    handlePointerOver(event);
  });
  document.addEventListener("mouseout", (event) => {
    if (lastPointerType === "touch" || isCoarsePointer()) return;
    handlePointerOut(event);
  });

  document.addEventListener("focusin", (event) => {
    const target = event.target;
    if (!isElement(target)) return;
    const trigger = target.closest(ANY_TRIGGER_SELECTOR);
    if (!trigger) return;
    if (lastPointerType === "touch" || isCoarsePointer()) return;
    if (!isFocusVisible(trigger)) return;
    const root = rootFromNode(trigger);
    if (!root) return;
    const state = stateFor(root);
    state.focused = true;
    clearCloseTimer(state);
    if (!isOpen(root) || activeRoot !== root) openTooltip(root);
  });

  document.addEventListener("focusout", (event) => {
    const root = rootFromNode(event.target);
    if (!root) return;
    const related = event.relatedTarget;
    if (related instanceof Node && root.contains(related)) return;
    const state = stateFor(root);
    state.focused = false;
    if (!state.pinned && !state.hovered) closeTooltip(root, false);
  });

  document.addEventListener("click", (event) => {
    const target = event.target;
    const trigger = isElement(target) ? target.closest(TRIGGER_SELECTOR) : null;
    if (!trigger) {
      if (activeRoot) {
        if (!activeRoot.isConnected) {
          activeRoot = null;
        } else if (!(target instanceof Node) || !activeRoot.contains(target)) {
          closeTooltip(activeRoot, false);
        }
      }
      return;
    }
    const root = rootFromNode(trigger);
    if (!root) return;
    event.preventDefault();
    const state = stateFor(root);
    clearCloseTimer(state);
    if (activeRoot && activeRoot !== root && activeRoot.isConnected) closeTooltip(activeRoot, false);
    if (isOpen(root)) {
      if (state.pinned) {
        closeTooltip(root, false);
      } else {
        state.pinned = true;
        activeRoot = root;
        setOpen(root, true);
      }
    } else {
      state.pinned = true;
      openTooltip(root);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !activeRoot) return;
    const root = activeRoot;
    if (!root.isConnected) {
      activeRoot = null;
      return;
    }
    event.preventDefault();
    closeTooltip(root, true);
  });

  document.addEventListener("zapiro:close-tooltips", () => {
    if (activeRoot) closeTooltip(activeRoot, false);
  });

  const reposition = () => {
    if (!activeRoot) return;
    if (!activeRoot.isConnected) {
      activeRoot = null;
      return;
    }
    const trigger = triggerFor(activeRoot);
    const panel = panelFor(activeRoot);
    if (trigger && panel && !panel.hidden) placeTooltip(trigger, panel);
  };
  window.addEventListener("resize", reposition);
  window.addEventListener("scroll", reposition, true);
})();

/* ---------------- Rolagem até aviso, segredo ou erro da ação ---------------- */
(() => {
  const FEEDBACK_SELECTOR = ".inline-notice, .outbound-webhook-secret-callout, .outbound-webhook-error";
  const hasFeedbackTarget = () => Boolean(
    document.querySelector(`${FEEDBACK_SELECTOR}, .notice-banner, [data-outbound-secret]`),
  );
  if (!hasFeedbackTarget()) return;

  const isVisible = (el) => Boolean(
    el
    && el.isConnected
    && !el.closest("[hidden]")
    && (typeof el.getClientRects !== "function" || el.getClientRects().length > 0),
  );
  const visibleFeedback = (root) => Array.from(root.querySelectorAll(FEEDBACK_SELECTOR)).filter(isVisible);
  const scrollOffset = () => {
    const topbar = document.querySelector(".app-topbar");
    return (topbar ? topbar.getBoundingClientRect().height : 0) + 12;
  };
  const chooseTarget = (section, feedback) => {
    if (!section || feedback.length === 0) return section || feedback[0] || null;
    const offset = scrollOffset();
    const available = window.innerHeight - offset;
    const sectionRect = section.getBoundingClientRect();
    const feedbackBottom = Math.max(...feedback.map((el) => el.getBoundingClientRect().bottom - sectionRect.top));
    // Se o aviso (e o segredo, quando existe) cabe abaixo do cabeçalho fixo junto
    // com o início da seção, preserva o título em vez de escondê-lo atrás da topbar.
    if (feedbackBottom > 0 && feedbackBottom <= available) return section;
    return feedback[0];
  };
  const findTarget = () => {
    const rawHash = window.location.hash ? window.location.hash.slice(1) : "";
    let anchor = null;
    if (rawHash) {
      let id = rawHash;
      try { id = decodeURIComponent(rawHash); } catch { /* hash inválido: usa o valor literal */ }
      anchor = document.getElementById(id);
    }
    if (isVisible(anchor) && anchor instanceof Element) {
      const feedback = visibleFeedback(anchor);
      if (feedback.length === 0) return anchor;
      return chooseTarget(anchor, feedback);
    }
    const candidates = Array.from(document.querySelectorAll(`${FEEDBACK_SELECTOR}, .notice-banner`)).filter(isVisible);
    const first = candidates[0];
    if (!first) return null;
    if (first.matches(".notice-banner")) return first;
    const section = first.closest("section[id], section.panel-card") || first.closest("section");
    if (!section) return first;
    const feedback = visibleFeedback(section);
    return chooseTarget(section, feedback.length > 0 ? feedback : [first]);
  };
  const scrollToTarget = () => {
    const target = findTarget();
    if (!target) return;
    const offset = scrollOffset();
    const top = Math.max(0, target.getBoundingClientRect().top + window.scrollY - offset);
    let reduce = false;
    try {
      reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch { /* sem matchMedia: usa rolagem suave padrão */ }
    window.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
  };

  try {
    if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
  } catch { /* histórico indisponível */ }

  window.requestAnimationFrame(() => scrollToTarget());
  window.addEventListener("pageshow", () => {
    window.requestAnimationFrame(() => scrollToTarget());
  });
})();

/* ---------------- Painel de tags (criar, editar, cores e prévia) ---------------- */
(() => {
  const panelRoot = document.getElementById("chat-tags");
  if (!panelRoot) return;

  const PALETTE = {
    slate: { bg: "#E2E8F0", fg: "#1E293B" },
    blue: { bg: "#DBEAFE", fg: "#1E3A8A" },
    teal: { bg: "#CCFBF1", fg: "#115E59" },
    green: { bg: "#DCFCE7", fg: "#14532D" },
    amber: { bg: "#FEF3C7", fg: "#78350F" },
    orange: { bg: "#FFEDD5", fg: "#7C2D12" },
    rose: { bg: "#FFE4E6", fg: "#881337" },
    violet: { bg: "#EDE9FE", fg: "#4C1D95" },
  };
  const HEX_RE = /^#[0-9a-fA-F]{6}$/;

  const contrastText = (hex) => {
    const channel = (value) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const r = channel(parseInt(hex.slice(1, 3), 16));
    const g = channel(parseInt(hex.slice(3, 5), 16));
    const b = channel(parseInt(hex.slice(5, 7), 16));
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000000" : "#FFFFFF";
  };

  const formParts = (panel) => {
    const form = panel.querySelector("[data-tag-form]");
    if (!form) return null;
    return {
      form,
      name: form.querySelector("[data-tag-name-input]"),
      hiddenColor: form.querySelector("[data-tag-color-value]"),
      picker: form.querySelector("[data-tag-color-picker]"),
      hex: form.querySelector("[data-tag-color-hex]"),
      preview: form.querySelector("[data-tag-preview-chip]"),
      radios: Array.from(form.querySelectorAll("[data-tag-palette]")),
      tagId: form.querySelector("[data-tag-form-tag-id]"),
    };
  };

  const updatePreview = (panel) => {
    const parts = formParts(panel);
    if (!parts || !parts.preview || !parts.hiddenColor) return;
    const name = parts.name && parts.name.value.trim() ? parts.name.value.trim() : "Prévia da tag";
    parts.preview.textContent = name;
    const value = parts.hiddenColor.value;
    if (PALETTE[value]) {
      parts.preview.style.backgroundColor = PALETTE[value].bg;
      parts.preview.style.color = PALETTE[value].fg;
      return;
    }
    if (HEX_RE.test(value)) {
      parts.preview.style.backgroundColor = value.toUpperCase();
      parts.preview.style.color = contrastText(value.toUpperCase());
    }
  };

  const hexDirtyByPanel = new WeakMap();

  const setFormColor = (panel, color) => {
    const parts = formParts(panel);
    if (!parts || !parts.hiddenColor) return;
    hexDirtyByPanel.set(panel, false);
    const raw = typeof color === "string" ? color.trim() : "";
    if (PALETTE[raw]) {
      const entry = PALETTE[raw];
      parts.hiddenColor.value = raw;
      if (parts.picker) parts.picker.value = entry.bg;
      if (parts.hex) parts.hex.value = entry.bg;
      parts.radios.forEach((radio) => {
        radio.checked = radio.value === raw;
      });
    } else if (HEX_RE.test(raw)) {
      const hex = raw.toUpperCase();
      parts.hiddenColor.value = hex;
      if (parts.picker) parts.picker.value = hex;
      if (parts.hex) parts.hex.value = hex;
      parts.radios.forEach((radio) => {
        radio.checked = false;
      });
    } else {
      const entry = PALETTE.slate;
      parts.hiddenColor.value = "slate";
      if (parts.picker) parts.picker.value = entry.bg;
      if (parts.hex) parts.hex.value = entry.bg;
      parts.radios.forEach((radio) => {
        radio.checked = radio.value === "slate";
      });
    }
    updatePreview(panel);
  };

  const formPanels = Array.from(panelRoot.querySelectorAll("[data-tag-form-panel]"));

  formPanels.forEach((panel) => {
    const parts = formParts(panel);
    if (!parts) return;
    setFormColor(panel, parts.hiddenColor ? parts.hiddenColor.value : "slate");
    if (parts.name) {
      parts.name.addEventListener("input", () => updatePreview(panel));
    }
    parts.radios.forEach((radio) => {
      radio.addEventListener("change", () => {
        if (radio.checked) setFormColor(panel, radio.value);
      });
    });
    if (parts.picker) {
      parts.picker.addEventListener("input", () => setFormColor(panel, parts.picker.value));
    }
    if (parts.hex) {
      parts.hex.addEventListener("input", () => {
        hexDirtyByPanel.set(panel, true);
        const value = parts.hex.value.trim();
        if (!HEX_RE.test(value)) return;
        const hex = value.toUpperCase();
        if (parts.hiddenColor) parts.hiddenColor.value = hex;
        if (parts.picker) parts.picker.value = hex;
        parts.radios.forEach((radio) => {
          radio.checked = false;
        });
        updatePreview(panel);
      });
    }
    if (parts.form && parts.hex) {
      parts.form.addEventListener("submit", () => {
        if (hexDirtyByPanel.get(panel) === true && parts.hex) {
          parts.hiddenColor.value = parts.hex.value.trim();
        }
      });
    }
  });

  const details = panelRoot.querySelector("details.tag-panel-details");
  let lastOpener = null;

  const closeForm = (panel, restoreFocus = true) => {
    if (!panel) return;
    const hadFocus = panel.contains(document.activeElement);
    panel.classList.remove("is-open");
    panel.hidden = true;
    if (restoreFocus && hadFocus) lastOpener?.focus({ preventScroll: true });
  };

  const openForm = (mode, opener) => {
    const panel = document.getElementById(`tag-${mode}-form-panel`);
    if (!panel) return;
    document.dispatchEvent(new window.Event("zapiro:close-tooltips"));
    formPanels.forEach((other) => {
      if (other !== panel) closeForm(other, false);
    });
    lastOpener = opener || panelRoot.querySelector("[data-tag-new]");
    hexDirtyByPanel.set(panel, false);
    if (details) details.open = true;
    panel.hidden = false;
    panel.classList.add("is-open");
    if (mode === "create") {
      const parts = formParts(panel);
      if (parts && parts.name) parts.name.value = "";
      if (parts && parts.tagId) parts.tagId.value = "";
      setFormColor(panel, "slate");
    } else if (mode === "edit" && opener) {
      const parts = formParts(panel);
      if (parts && parts.tagId) parts.tagId.value = opener.dataset.tagId || "";
      if (parts && parts.name) parts.name.value = opener.dataset.tagName || "";
      setFormColor(panel, opener.dataset.tagColor || "slate");
    }
    const parts = formParts(panel);
    if (parts && parts.name) {
      try {
        parts.name.focus({ preventScroll: true });
      } catch {
        parts.name.focus();
      }
    }
    if (!window.matchMedia("(max-width: 760px)").matches) panel.scrollIntoView({ block: "nearest" });
  };

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const newBtn = target.closest("[data-tag-new]");
    if (newBtn) {
      event.preventDefault();
      openForm("create");
      return;
    }
    const editBtn = target.closest("[data-tag-edit]");
    if (editBtn) {
      event.preventDefault();
      openForm("edit", editBtn);
      return;
    }
    const closeBtn = target.closest("[data-tag-form-close]");
    if (closeBtn) {
      event.preventDefault();
      closeForm(closeBtn.closest("[data-tag-form-panel]"));
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const openPanel = panelRoot.querySelector("[data-tag-form-panel].is-open");
    if (!openPanel) return;
    event.preventDefault();
    closeForm(openPanel);
  });
})();

/* ---------------- Página de envio por link (send_media/prepare_media_upload) ---------------- */
(() => {
  const form = document.querySelector("[data-send-media]");
  if (!form) return;
  const token = form.getAttribute("data-send-media-token") || window.location.pathname.split("/").pop() || "";
  const fileInput = form.querySelector("[data-media-file]");
  const captionInput = form.querySelector('textarea[name="caption"]');
  const preview = form.querySelector("[data-media-preview]");
  const statusEl = form.querySelector("[data-send-media-status]");
  const submitBtn = form.querySelector("[data-send-media-submit]");
  let previewUrl = null;

  function setStatus(message, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.classList.toggle("is-error", isError);
  }

  function clearPreview() {
    if (previewUrl) {
      window.URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    if (preview) {
      preview.innerHTML = "";
      preview.hidden = true;
    }
  }

  function showPreview(file) {
    clearPreview();
    if (!file || !preview) return;
    preview.hidden = false;
    const isImage = (file.type && file.type.startsWith("image/")) || /\.(jpe?g|png|webp)$/i.test(file.name || "");
    if (isImage) {
      previewUrl = window.URL.createObjectURL(file);
      const img = document.createElement("img");
      img.src = previewUrl;
      img.alt = "Prévia do arquivo selecionado";
      img.className = "send-media-preview-img";
      preview.appendChild(img);
    } else {
      const label = document.createElement("span");
      label.className = "send-media-preview-file";
      label.textContent = file.name || "Arquivo selecionado";
      preview.appendChild(label);
    }
  }

  function sizeLimitFor(file) {
    const type = (file.type || "").toLowerCase();
    const name = (file.name || "").toLowerCase();
    if (type === "application/pdf" || name.endsWith(".pdf")) return 10 * 1024 * 1024;
    if (type.startsWith("image/") || /\.(jpe?g|png|webp)$/i.test(name)) return 5 * 1024 * 1024;
    return 10 * 1024 * 1024;
  }

  if (fileInput) {
    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      setStatus("");
      showPreview(file || null);
    });
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = fileInput && fileInput.files ? fileInput.files[0] : null;
    if (!file) {
      setStatus("Escolha um arquivo para enviar.", true);
      return;
    }
    if (file.size > sizeLimitFor(file)) {
      setStatus("Este arquivo passa do limite de 5 MB para imagens ou 10 MB para PDF.", true);
      return;
    }
    const caption = captionInput ? String(captionInput.value || "") : "";
    const headers = {
      "Content-Type": file.type || "application/octet-stream",
      "X-Zapiro-Filename": encodeURIComponent(file.name || "arquivo"),
    };
    if (caption.trim()) headers["X-Zapiro-Caption"] = encodeURIComponent(caption.trim());
    if (submitBtn) submitBtn.disabled = true;
    setStatus("Enviando arquivo…");
    try {
      const res = await fetch(`/send-media/${encodeURIComponent(token)}`, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Não foi possível enviar o arquivo.");
      clearPreview();
      if (fileInput) fileInput.value = "";
      setStatus(data.message || "Arquivo enviado.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Não foi possível enviar o arquivo.", true);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
})();
