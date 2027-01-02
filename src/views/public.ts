import type { AppConfig } from "../config.js";
import { externalTranscriptionEnabled, isTinyAsrTranscriptionUrl, localTranscriptionEnabled } from "../config.js";
import { esc, ICONS, OPEN_SOURCE_URL, publicLayout, unofficialApiCallout } from "./layout.js";

function transcribeDisclosure(config: AppConfig): string {
  if (localTranscriptionEnabled(config)) {
    if (isTinyAsrTranscriptionUrl(config.transcribeUrl)) {
      return `TinyASR local (ativo neste servidor): a transcrição roda no próprio servidor do Zapiro, sem serviço externo e sem detecção automática de idioma — quando nenhum idioma é pedido, usa o padrão configurado (português por padrão). Só o áudio pedido pelo assistente é processado, em memória temporária, e o buffer é zerado logo depois. O motor TinyASR e seus modelos são Apache 2.0; os modelos foram treinados principalmente com o YODAS v3 (CC BY 3.0) e a detecção de voz usa Silero VAD (MIT).`;
    }
    return `Whisper local (ativo neste servidor): a transcrição roda no próprio servidor do Zapiro, sem serviço externo. Só o áudio pedido pelo assistente é processado, em memória temporária, e o buffer é zerado logo depois.`;
  }
  if (config.transcribeUrl) {
    return `A transcrição usa um serviço configurado pelo operador (externo): apenas o áudio solicitado pelo assistente é processado, em memória temporária, e o buffer é zerado logo depois.`;
  }
  if (config.transcribeProvider === "deepgram") {
    return `Deepgram (ativo neste servidor): apenas o áudio solicitado pelo agente é enviado para transcrição em pt-BR e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  if (config.transcribeProvider === "openai") {
    return `OpenAI / Whisper (ativo neste servidor): apenas o áudio solicitado pelo agente é enviado para transcrição em português e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  return `Nenhum provedor de transcrição está ativo neste servidor no momento — nenhum áudio é enviado a terceiros.`;
}

function securityMediaTranscription(config: AppConfig): string {
  if (localTranscriptionEnabled(config)) {
    if (isTinyAsrTranscriptionUrl(config.transcribeUrl)) {
      return `A transcrição, quando ligada, roda no TinyASR local deste servidor, sem serviço externo e sem detecção automática de idioma.`;
    }
    return `A transcrição, quando ligada, roda no Whisper local deste servidor, sem serviço externo.`;
  }
  if (config.transcribeUrl) {
    return `A transcrição, quando ligada, usa um serviço configurado pelo operador (externo): apenas o áudio solicitado pelo assistente é enviado para transcrição e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  if (config.transcribeProvider === "deepgram") {
    return `A transcrição, quando ligada, usa o Deepgram (serviço externo): apenas o áudio solicitado pelo assistente é enviado para transcrição em pt-BR e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  if (config.transcribeProvider === "openai") {
    return `A transcrição, quando ligada, usa a OpenAI / Whisper (serviço externo): apenas o áudio solicitado pelo assistente é enviado para transcrição em português e o buffer em memória é zerado imediatamente após o retorno.`;
  }
  return `A transcrição não está ativa neste servidor no momento — nenhum áudio é enviado a terceiros.`;
}

function mailDisclosure(): string {
  return `Autenticação e e-mails de login/verificação são processados pelo Clerk (provedor de identidade). Este servidor não envia e-mails de login nem armazena códigos de acesso.`;
}

export function landingPage(config: AppConfig, isLoggedIn = false): string {
  const ctaHref = isLoggedIn ? "/" : "/signup";
  const assistants = [
    ["grok-bot", "Grok Bot", "SpaceX.ai"],
    ["dots", "Dots", "OpenAI"],
    ["duet", "Duet", "Anthropic"],
    ["muse", "Muse", "Meta"],
  ] as const;
  const assistantsText = "Grok Bot (SpaceX.ai), Dots (OpenAI), Duet (Anthropic) ou Muse (Meta)";
  const transcriptionActive = Boolean(config.transcribeUrl) || config.transcribeProvider !== "none";
  const mediaTranscriptionCopy = transcriptionActive
    ? "<p>Também transcreve áudios, incluindo o dos vídeos. Nos áudios longos, transcreve só o início e avisa.</p>"
    : "";
  const mediaReadFaq = transcriptionActive
    ? " Também transcreve áudios e o áudio dos vídeos; nos áudios longos, transcreve só o início e avisa." +
      (externalTranscriptionEnabled(config)
        ? ' Para transcrever, o áudio é enviado a um serviço externo, conforme a <a href="/privacidade">Política de Privacidade</a>.'
        : "")
    : "";
  const assistantCards = assistants
    .map(
      ([file, name, company]) => `<li class="assistant-card">
              <img src="/assets/assistant-${file}.svg" width="72" height="72" alt="" loading="lazy" decoding="async">
              <span class="assistant-id"><span class="assistant-name">${name}</span><span class="assistant-company">${company}</span></span>
            </li>`,
    )
    .join("\n            ");

  const body = `
    <section class="hero">
      <div class="hero-inner">
        <div>
          <div class="hero-topline">
            <span class="eyebrow">${ICONS.chat} Seu WhatsApp + seu assistente de IA</span>
            <a class="hero-open-source" href="${OPEN_SOURCE_URL}" target="_blank" rel="noopener noreferrer">${ICONS.github}<span>Código aberto · MIT</span></a>
          </div>
          <h1>Seu WhatsApp conectado ao seu assistente de IA.</h1>
          <p class="hero-lead">
            Conecte em poucos minutos e peça para o <strong>${assistantsText}</strong> resumir conversas, ler imagens e PDFs, encontrar recados e preparar respostas. <strong>Você escolhe</strong> o que ele pode ver.
          </p>
          <div class="hero-actions">
            <a class="btn btn-on-dark" href="${ctaHref}">${isLoggedIn ? "Abrir meu painel" : "Conectar meu WhatsApp"}</a>
            <a class="btn btn-ghost-dark" href="/seguranca">${ICONS.lock} Como protegemos seus dados</a>
          </div>
          <p class="hero-cta-note">Grátis no primeiro número · Sem cartão · Leva 2 minutos</p>
          <div class="hero-micro">
            <span>${ICONS.check} Fácil de conectar</span>
            <span>${ICONS.check} Você decide conversa por conversa</span>
            <span>${ICONS.check} Nada aparece no painel</span>
          </div>
        </div>

        <div class="hero-visual">
          <figure class="hero-art">
            <img src="/assets/hero-whatsapp-assistants.jpg" width="1152" height="864" alt="Mascote fofo do WhatsApp cercado por assistentes de IA de pelúcia, com ícones de conversa" decoding="async" fetchpriority="high">
            <figcaption class="hero-art-caption">
              <span>Você escolhe conversa por conversa</span>
              <span>Suas mensagens não aparecem no painel</span>
            </figcaption>
          </figure>
        </div>
      </div>
    </section>

    <section class="assistants-showcase" aria-labelledby="assistants-title">
      <div class="assistants-inner">
        <p class="assistants-kicker">Feito para os assistentes always-on de cada empresa</p>
        <h2 id="assistants-title" class="assistants-title">Seus assistentes favoritos, agora com o seu WhatsApp</h2>
        <div class="assistants-compose">
          <ul class="assistants-list">
            ${assistantCards}
          </ul>
          <div class="assistants-link" aria-hidden="true"><span></span>${ICONS.chat}<span></span></div>
          <div class="assistants-wa">
            <img src="/assets/whatsapp-badge.svg" width="72" height="72" alt="" loading="lazy" decoding="async">
            <span>Seu WhatsApp</span>
          </div>
        </div>
        <p class="assistants-note">E outros assistentes compatíveis.</p>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <div class="section-kicker">Por que usar</div>
        <h2>Simples, privado e do seu jeito</h2>
      </div>
      <div class="grid-4">
        <article class="card">
          <div class="card-icon">${ICONS.qr}</div>
          <h3>Conexão fácil</h3>
          <p>Conecte seu WhatsApp em poucos minutos, com código de 8 dígitos ou QR code.</p>
        </article>
        <article class="card">
          <div class="card-icon">${ICONS.shield}</div>
          <h3>Privacidade total</h3>
          <p>Você escolhe, conversa por conversa, o que o assistente pode ler ou responder. E nenhuma mensagem aparece no painel.</p>
        </article>
        <article class="card">
          <div class="card-icon">${ICONS.clock}</div>
          <h3>Conteúdo sem salvar em disco</h3>
          <p>O conteúdo das mensagens fica só na memória temporária por 1 hora, 6 horas, 24 horas (padrão), 3 dias, 5 dias ou 7 dias, como você preferir, e depois some automaticamente. Quanto maior o prazo, mais conteúdo fica retido na memória temporária. Só a referência técnica criptografada (identificador, direção e horário, sem conteúdo) das conversas liberadas fica no banco para buscar histórico depois; ela é apagada ao bloquear a conversa ou em “Desconectar e apagar tudo”. Se uma mensagem chegar antes de a conversa existir, a referência fica pendente, igualmente criptografada, até a conversa ser criada; pendências são apagadas ao bloquear/revogar ou em “Desconectar e apagar tudo” e expiram em 30 dias.</p>
        </article>
        <article class="card">
          <div class="card-icon">${ICONS.check}</div>
          <h3>Grátis no primeiro número</h3>
          <p>Seu primeiro número de WhatsApp é 100% gratuito, sem cartão de crédito.</p>
        </article>
      </div>

      <aside class="open-source-panel" aria-labelledby="open-source-title">
        <div class="open-source-card-icon">${ICONS.github}</div>
        <div class="open-source-card-body">
          <span class="open-source-card-kicker">Código aberto · Licença MIT</span>
          <h3 id="open-source-title">Sem caixa-preta: audite exatamente como o Zapiro trata suas mensagens</h3>
          <p>O código do Zapiro é 100% aberto no GitHub, sob licença MIT. Qualquer pessoa pode verificar exatamente como o servidor recebe, criptografa e descarta suas mensagens. Você pode usar a versão hospedada em zapiro.app ou rodar o Zapiro no próprio servidor (self-hosted) e controlar a infraestrutura.</p>
          <div class="open-source-card-actions">
            <a class="btn btn-primary" href="${OPEN_SOURCE_URL}" target="_blank" rel="noopener noreferrer">${ICONS.github} Ver código no GitHub</a>
          </div>
        </div>
      </aside>
    </section>

    <section class="section">
      <div class="section-head">
        <div class="section-kicker">Leva 2 minutos</div>
        <h2>Como conectar</h2>
      </div>
      <div class="grid-3">
        <article class="card">
          <div class="step-num">1</div>
          <h3>Entre com seu e-mail</h3>
          <p>Sem senha. É só usar o link mágico que chega no seu e-mail.</p>
        </article>
        <article class="card">
          <div class="step-num">2</div>
          <h3>Conecte com código de 8 dígitos ou QR code</h3>
          <p>No WhatsApp do celular, abra os dispositivos conectados e digite o código de 8 dígitos ou leia o QR code.</p>
        </article>
        <article class="card">
          <div class="step-num">3</div>
          <h3>Escolha e conecte</h3>
          <p>Diga quais conversas o assistente pode ver e conecte o ${assistantsText}.</p>
        </article>
      </div>
      <p class="usage-jump"><a href="#como-usar">Já conectou? Veja o que pedir ao seu assistente ↓</a></p>
    </section>

    <section class="section usage-guide" id="como-usar" tabindex="-1" aria-labelledby="usage-title">
      <div class="section-head">
        <div class="section-kicker">Como usar</div>
        <h2 id="usage-title">O que pedir ao seu assistente</h2>
        <p>Depois de conectar, é só conversar com seu assistente em linguagem natural, como você faria com alguém do dia a dia.</p>
      </div>

      <p class="usage-subtitle">Na prática, o que pedir ao seu assistente</p>
      <ul class="usage-grid">
        <li class="card usage-item">
          <div class="card-icon">${ICONS.chat}</div>
          <h3>Resumir conversas e grupos</h3>
          <p>Peça um panorama das últimas conversas ou foque em um grupo específico. Nos grupos, o assistente identifica quem escreveu pelo nome e mostra quem mencionou você.</p>
          <p class="usage-prompt">“Resuma minhas últimas conversas do WhatsApp.”</p>
          <p class="usage-prompt">“O que rolou hoje no grupo da família?”</p>
        </li>
        <li class="card usage-item">
          <div class="card-icon">${ICONS.search}</div>
          <h3>Buscar recados, links ou decisões</h3>
          <p>Encontre algo que passou em conversas que você liberou para leitura.</p>
          <p class="usage-prompt">“Procure o link da reunião que o João mandou.”</p>
          <p class="usage-prompt">“Qual foi a decisão sobre o orçamento no grupo do projeto?”</p>
        </li>
        <li class="card usage-item">
          <div class="card-icon">${ICONS.clock}</div>
          <h3>Puxar histórico mais antigo sob demanda</h3>
          <p>Normalmente o assistente só vê as mensagens dentro da retenção que você escolheu — 1 hora, 6 horas, 24 horas (padrão), 3 dias, 5 dias ou 7 dias. Quando precisar de algo mais antigo, ele pode pedir mais histórico de uma conversa específica já liberada — e essas mensagens ficam disponíveis por 1 hora, só na memória temporária.</p>
          <p class="usage-prompt">“Preciso de mensagens mais antigas do grupo X, pode buscar o histórico anterior?”</p>
        </li>
        <li class="card usage-item">
          <div class="card-icon">${ICONS.eye}</div>
          <h3>${transcriptionActive ? "Ler imagens, PDFs, áudios e vídeos" : "Ler imagens, PDFs e vídeos"}</h3>
          <p>Nas conversas liberadas, você pode pedir para o assistente ver imagens e figurinhas, ler o texto de PDFs (até 10 MB e no máximo 30 páginas) e analisar quadros de vídeo.</p>
          ${mediaTranscriptionCopy}
          <p>Os arquivos são processados só em memória temporária e descartados em seguida.</p>
          ${transcriptionActive ? '<p class="usage-prompt">“Transcreva e resuma o áudio que a Maria mandou.”</p>' : ""}
          <p class="usage-prompt">“Resuma o PDF que o João mandou.”</p>
        </li>
        <li class="card usage-item">
          <div class="card-icon">${ICONS.send}</div>
          <h3>Enviar imagens e PDFs <span class="badge badge-reply">Novo</span></h3>
          <p>Envie imagens JPEG, PNG ou WebP de até 5 MB e PDFs de até 10 MB, somente para conversas liberadas como “Ler e enviar”. Se o assistente não conseguir anexar o arquivo, ele gera um link para você escolher o arquivo no painel.</p>
          <p>Antes de enviar, o Zapiro remove das imagens os metadados, como localização (EXIF/GPS). O arquivo é apagado do Zapiro logo após o envio.</p>
          <p class="usage-prompt">“Mande esta imagem para a Ana.”</p>
        </li>
        <li class="card usage-item">
          <div class="card-icon">${ICONS.send}</div>
          <h3>Redigir e enviar mensagens</h3>
          <p>O envio só funciona nas conversas ou grupos em que você liberou “Ler e enviar”, um a um, sem envio em lote. O assistente é orientado a confirmar com você antes de enviar.</p>
          <p class="usage-prompt">“Escreva uma resposta para a Ana confirmando o horário de amanhã.”</p>
        </li>
      </ul>

      <div class="usage-perms">
        <div class="usage-perms-head">
          <h3 class="usage-subtitle">Permissões na prática</h3>
          <p class="usage-perms-lead">Você decide conversa por conversa nas abas Contatos e Grupos do painel. <a href="/seguranca">Veja os detalhes de segurança</a>.</p>
        </div>
        <div class="usage-perm-grid">
          <article class="usage-perm usage-perm-blocked">
            <div class="usage-perm-title">${ICONS.ban}<h4>Bloqueado</h4></div>
            <p>O assistente não vê nada dessa conversa.</p>
          </article>
          <article class="usage-perm usage-perm-read">
            <div class="usage-perm-title">${ICONS.eye}<h4>Só leitura</h4></div>
            <p>Padrão em conversas individuais e grupos novos — o assistente lê e resume, mas não envia.</p>
          </article>
          <article class="usage-perm usage-perm-reply">
            <div class="usage-perm-title">${ICONS.send}<h4>Ler e enviar</h4></div>
            <p>Você libera um a um; aí o assistente pode enviar mensagens, imagens e PDFs, sem envio em lote.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="callout callout-warn" role="note">
        ${ICONS.alert}
        <div>
          <strong>Serviço independente</strong>
          O Zapiro não é afiliado ao WhatsApp e usa uma conexão não oficial. Use com moderação. <a href="/termos#api-nao-oficial">Saiba mais</a>.
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <div class="section-kicker">Perguntas frequentes</div>
        <h2>Dúvidas comuns</h2>
      </div>
      <div class="faq-list">
        <details class="faq-item">
          <summary>Quais assistentes posso conectar?</summary>
          <div class="faq-body">${assistantsText} e outros assistentes compatíveis.</div>
        </details>
        <details class="faq-item">
          <summary>É grátis?</summary>
          <div class="faq-body">Sim. Seu primeiro número de WhatsApp é 100% gratuito, sem cartão de crédito. Cada e-mail pode conectar 1 número de WhatsApp.</div>
        </details>
        <details class="faq-item">
          <summary>O assistente pode mandar mensagem sozinho?</summary>
          <div class="faq-body">Ele só pode enviar mensagens, imagens e PDFs nas conversas em que você liberou “Ler e enviar”, uma por uma, sem envio em lote. O assistente é orientado a confirmar com você antes de cada envio.</div>
        </details>
        <details class="faq-item">
          <summary>O assistente consegue ler imagens, PDFs e áudios?</summary>
          <div class="faq-body">Sim, quando você pedir e só nas conversas liberadas. Ele vê imagens e figurinhas, extrai o texto de PDFs (até 10 MB e no máximo 30 páginas; PDFs escaneados ou protegidos por senha não têm texto extraído) e analisa quadros de vídeo.${mediaReadFaq} Os arquivos são processados só em memória temporária e descartados em seguida.</div>
        </details>
        <details class="faq-item">
          <summary>Dá para enviar imagens e PDFs pelo assistente?</summary>
          <div class="faq-body">Sim, somente nas conversas liberadas como “Ler e enviar”. Ele envia imagens JPEG, PNG ou WebP de até 5 MB e PDFs de até 10 MB. Ele é orientado a confirmar com você antes de enviar. Se não conseguir anexar o arquivo, gera um link válido por 10 minutos para você escolher e enviar o arquivo pelo painel. O Zapiro remove das imagens os metadados de localização (EXIF/GPS); os PDFs são enviados como estão. O arquivo é apagado do Zapiro logo após o envio.</div>
        </details>
        <details class="faq-item">
          <summary>Minhas mensagens aparecem no painel?</summary>
          <div class="faq-body">Não. O painel mostra só os nomes das conversas e o que você liberou.</div>
        </details>
        <details class="faq-item">
          <summary>Por quanto tempo as mensagens ficam guardadas?</summary>
          <div class="faq-body">O conteúdo das mensagens fica só na memória temporária, sem salvar conteúdo em disco, por 1 hora, 6 horas, 24 horas (padrão), 3 dias, 5 dias ou 7 dias, como você escolher. Quanto maior o prazo, mais conteúdo fica guardado na memória temporária; depois, tudo expira automaticamente. Para permitir buscar histórico mesmo depois desse prazo, a referência técnica da mensagem mais recente (identificador, direção e horário, sem conteúdo) de cada conversa liberada fica guardada criptografada (AES-256-GCM) no banco; conversas bloqueadas não guardam essa referência. Se ela chegar antes de a conversa existir, fica pendente (também criptografada) e é aplicada quando a conversa é criada. A referência e as pendências são apagadas ao bloquear a conversa, ao revogar a mensagem apontada ou em “Desconectar e apagar tudo”; pendências antigas expiram em 30 dias. O conteúdo pode ser apagado quando você quiser em “Limpar apenas o cache de mensagens”.</div>
        </details>
        <details class="faq-item">
          <summary>Como enviar feedback?</summary>
          <div class="faq-body">Peça ao seu assistente para enviar sua opinião sobre o Zapiro ou use o formulário de feedback do painel. O feedback fica salvo junto com o seu e-mail, então não inclua conteúdo das suas conversas.</div>
        </details>
        <details class="faq-item">
          <summary>E se eu quiser sair?</summary>
          <div class="faq-body">É só desconectar e apagar tudo em 1 clique.</div>
        </details>
      </div>
    </section>

    <section class="section">
      <div class="cta-band">
        <div>
          <h2>Conecte seu WhatsApp ao seu assistente</h2>
          <p>Fácil, privado e grátis no primeiro número.</p>
        </div>
        <div class="hero-actions">
          <a class="btn btn-on-dark" href="${ctaHref}">${isLoggedIn ? "Ir para o painel" : "Começar grátis"}</a>
          <a class="btn btn-ghost-dark" href="/seguranca">Como protegemos seus dados</a>
        </div>
        <p class="cta-band-note">Grátis no primeiro número · Sem cartão · Leva 2 minutos</p>
      </div>
    </section>

    <div class="mobile-cta-bar" role="region" aria-label="Criar conta ou entrar">
      ${
        isLoggedIn
          ? `<a class="btn mobile-cta-primary" href="/">Abrir meu painel</a>`
          : `<a class="btn mobile-cta-primary" href="${ctaHref}">Criar conta grátis</a>
      <a class="btn mobile-cta-secondary" href="/login">Entrar</a>`
      }
    </div>`;

  return publicLayout({
    title: "Seu WhatsApp no seu assistente de IA",
    shareTitle: "Zapiro — Seu WhatsApp no seu assistente de IA",
    description: "Resuma conversas, leia imagens e PDFs e responda no WhatsApp com sua IA. Grátis no 1º número.",
    path: "/",
    active: "home",
    isLoggedIn,
    config,
    body,
  });
}

export function privacyPage(config: AppConfig, isLoggedIn = false): string {
  const updated = "1 de janeiro de 2027";
  const body = `
    <div class="doc-wrap">
      <article class="doc-card">
        <div class="stack-sm">
          <span class="badge badge-navy" style="width:fit-content;">LGPD · Lei nº 13.709/2018</span>
          <h1>Política de Privacidade</h1>
          <p class="doc-meta">Última atualização: ${updated} · Controlador: <strong>${esc(config.controllerName)}</strong> · Contato/DPO: <a href="mailto:${esc(config.privacyContactEmail)}">${esc(config.privacyContactEmail)}</a></p>
        </div>

        <p>Esta política explica, em linguagem simples e transparente, quais dados são tratados pelo <strong>Zapiro</strong>, onde ficam armazenados, por quanto tempo são mantidos e como você pode revogar acessos ou apagar tudo imediatamente.</p>

        <p class="small muted">Integração não oficial do WhatsApp: <a href="/termos#api-nao-oficial">entenda os riscos</a>.</p>

        <aside class="open-source-card" aria-labelledby="open-source-privacy-title">
          <div class="open-source-card-icon">${ICONS.github}</div>
          <div class="open-source-card-body">
            <span class="open-source-card-kicker">Open source · Licença MIT</span>
            <h2 id="open-source-privacy-title">Código aberto para você auditar ou rodar no seu servidor</h2>
            <p>O Zapiro é um projeto open source sob licença MIT. Você pode auditar todo o código-fonte no GitHub para verificar como o servidor trata suas mensagens ou rodar o Zapiro no próprio servidor (self-hosted).</p>
            <div class="open-source-card-actions">
              <a class="btn btn-secondary btn-sm" href="${OPEN_SOURCE_URL}" target="_blank" rel="noopener noreferrer">${ICONS.github} Ver código no GitHub</a>
            </div>
          </div>
        </aside>

        <section class="doc-section">
          <h2>1. Quais dados tratamos</h2>
          <div class="doc-table-wrap">
            <table class="doc-table">
              <thead>
                <tr><th>Dado</th><th>Como é armazenado</th><th>Finalidade</th></tr>
              </thead>
              <tbody>
                <tr>
                  <td>E-mail da conta</td>
                  <td>Banco Postgres interno (texto)</td>
                  <td>Autenticação sem senha (código/link mágico) e vínculo de 1 número por e-mail.</td>
                </tr>
                <tr>
                  <td>Códigos de login, sessões e tokens OAuth</td>
                  <td>Apenas hash SHA-256</td>
                  <td>Autenticar sua sessão no painel e os assistentes de IA autorizados.</td>
                </tr>
                <tr>
                  <td>Seu número de WhatsApp</td>
                  <td>Nunca em texto claro: HMAC-SHA256 (para garantir 1 número por e-mail) + AES-256-GCM (para exibir mascarado, 4 primeiros e 4 últimos dígitos)</td>
                  <td>Vincular o número à sua conta.</td>
                </tr>
                <tr>
                  <td>Sessão do WhatsApp e token da integração não oficial</td>
                  <td>Criptografado (AES-256-GCM no app; volume interno da integração)</td>
                  <td>Manter o aparelho conectado para sincronizar e enviar mensagens autorizadas.</td>
                </tr>
                <tr>
                  <td>Lista de conversas (nome e permissão)</td>
                  <td>Metadados no Postgres; identificador da conversa/telefone protegido por HMAC-SHA256 e AES-256-GCM (nunca em texto claro)</td>
                  <td>Exibir o painel de permissões estilo WhatsApp para você controlar o acesso.</td>
                </tr>
                <tr>
                  <td>Tags de conversas e grupos</td>
                  <td>Metadados persistentes no Postgres: nome, cor, vínculos com conversas identificados por hash HMAC-SHA256, aliases LID/telefone também em hash e filtro do webhook. Não guardam conteúdo de mensagem, não armazenam telefone em texto claro e não alteram permissões. Sobrevivem à limpeza do cache temporário e são apagados em “Desconectar e apagar tudo”.</td>
                  <td>Organizar contatos e grupos, filtrar conversas e escolher quais conversas geram avisos no webhook de saída.</td>
                </tr>
                <tr>
                  <td>Texto das mensagens recentes</td>
                  <td><strong>Zero persistência do conteúdo em disco</strong>: cache volátil em memória (Redis), criptografado (AES-256-GCM), com expiração curta</td>
                  <td>Permitir leitura e busca rápida pelo agente apenas nas conversas permitidas.</td>
                </tr>
                <tr>
                  <td>Referência técnica para sincronizar histórico</td>
                  <td>Banco Postgres interno, criptografado (AES-256-GCM): identificador da mensagem mais recente, direção e horário, sem conteúdo, só de conversas liberadas; pode ficar temporariamente pendente até a conversa existir. Apagada ao bloquear a conversa, ao revogar a mensagem ou em “Desconectar e apagar tudo”; conversas bloqueadas não guardam essa referência e pendências antigas expiram em 30 dias.</td>
                  <td>Permitir pedir ao celular mensagens anteriores da conversa mesmo depois que as mensagens saem da memória temporária.</td>
                </tr>
                <tr>
                  <td>Arquivos de áudio, imagem, vídeo e documentos</td>
                  <td><strong>Zero armazenamento no banco do app</strong></td>
                  <td>Zero armazenamento do arquivo. Só metadados criptografados (endereço e chave para baixar, sem o arquivo) no cache temporário. O assistente baixa a mídia só quando pede, e só de conversas liberadas. O arquivo é processado em memória temporária e descartado em seguida.</td>
                </tr>
                <tr>
                  <td>Imagem ou PDF enviados</td>
                  <td><strong>Zero armazenamento</strong>: não ficam guardados. O arquivo é apenas verificado e processado em memória temporária; imagens são reencodificadas em memória temporária para remover EXIF/GPS (WebP é enviado como JPEG) e o arquivo é descartado em seguida. No fluxo de upload em duas etapas, o arquivo temporário fica em tmpfs e é apagado logo após o uso.</td>
                  <td>Conferir tipo e tamanho, remover metadados de imagem e enviar pelo WhatsApp somente em conversas liberadas como Ler e enviar. Nenhum byte do arquivo vai para o cache de mensagens nem para o banco.</td>
                </tr>
                <tr>
                  <td>Feedback sobre o Zapiro</td>
                  <td>Banco Postgres interno: seu e-mail, o texto enviado (até 1.000 caracteres), a origem (painel ou assistente), o nome do assistente quando enviado por ele e a data</td>
                  <td>Entender o que funciona bem ou não no Zapiro e melhorar o produto. Só é gravado quando você envia um feedback pelo painel ou quando um assistente conectado envia um pela tool de feedback.</td>
                </tr>
                <tr>
                  <td>Registro de envio (<code>send_log</code>)</td>
                  <td>Hash SHA-256 do conteúdo + hash HMAC-SHA256 do chat (sem telefone)</td>
                  <td>Aplicar a trava anti-spam (máximo de 5 destinatários para a mesma mensagem em 24h; para arquivos, no máximo 5 conversas para o mesmo arquivo em 24h, além de no máximo 10 envios de mídia por hora e 30 por dia).</td>
                </tr>
                <tr>
                  <td>Webhook de saída (opcional)</td>
                  <td>Banco Postgres interno: URL HTTPS escolhida por você, segredo criptografado (AES-256-GCM), filtros de conversas, tipo de conversa, menções e tags, opções de envio de nomes e de alteração pelo assistente, contagem de falhas e status da última entrega; histórico das 20 últimas entregas com evento, sucesso ou falha, status HTTP, resumo de erro, número de tentativas e data. O payload enviado não é gravado e não contém conteúdo de mensagem, mídia, telefone ou JID do remetente; nomes de tags e payload também nunca são gravados no histórico de entregas, em logs ou em telemetria. Os nomes das tags ficam como metadados persistentes no Postgres e só vão no aviso se você ativar a opção.</td>
                  <td>Avisar uma URL HTTPS pública cadastrada por você quando chega mensagem nova ao vivo em conversa liberada, para o assistente chamar <code>get_messages</code> com o <code>chat_id</code>. Apagado ao remover o webhook ou em “Desconectar e apagar tudo”, junto com o filtro de tags. Em conversas 1:1 o <code>chat_id</code> ainda pode conter o telefone enquanto o identificador opaco por conversa não for implementado.</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p><strong>Permissões por padrão:</strong> conversas individuais e grupos novos começam em <em>Só leitura</em> e o envio só é liberado quando você escolhe <em>Ler e enviar</em> em uma conversa ou grupo específico. Você pode bloquear ou liberar o envio quando quiser.</p>
        </section>

        <section class="doc-section">
          <h2>2. O que NÃO fazemos com seus dados</h2>
          <ul>
            <li>Não vendemos, alugamos ou compartilhamos suas mensagens com anunciantes ou corretoras de dados.</li>
            <li>Não utilizamos suas conversas para treinar modelos próprios de IA.</li>
            <li>Não carregamos fontes externas (como Google Fonts), scripts de analytics de terceiros ou pixels de rastreamento nas páginas do painel.</li>
            <li>Não permitimos que agentes de IA alterem suas permissões ou acessem conversas bloqueadas.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>3. Retenção e expiração automática</h2>
          <p>Você escolhe por quanto tempo o cache temporário em memória mantém as mensagens de texto, diretamente no painel: <strong>1 hora, 6 horas, 24 horas (padrão), 3 dias, 5 dias ou 7 dias</strong>. Não é retenção zero: o texto fica disponível para as tools do agente durante esse prazo e depois expira sozinho. Quanto maior o prazo escolhido, mais conteúdo de mensagens fica retido na memória temporária até expirar.</p>
          <ul>
            <li>Ao alterar o prazo (por exemplo, de 24 horas para 7 dias ou de 24 horas para 1 hora), a expiração das mensagens existentes é recalculada imediatamente; ao reduzir, o excesso é excluído.</li>
            <li>Reiniciar o serviço de cache ou o servidor apaga todo o conteúdo do cache de mensagens; a referência técnica das conversas liberadas permanece no banco.</li>
            <li>Uma rotina automática do servidor remove mensagens expiradas a cada <strong>30 segundos</strong>.</li>
            <li>Você também pode clicar em <strong>Limpar apenas o cache de mensagens</strong> a qualquer momento para zerar o conteúdo salvo sem desconectar o número; a referência técnica das conversas liberadas permanece.</li>
            <li>Para permitir buscar o histórico mesmo depois que as mensagens saem da memória temporária, a referência técnica (identificador, direção e horário, sem conteúdo) da mensagem mais recente de cada conversa liberada fica guardada criptografada (AES-256-GCM) no banco. Se a mensagem chegar antes de a conversa existir, a referência fica pendente, também criptografada, e é aplicada quando a conversa é criada. Conversas bloqueadas não guardam essa referência; ela e as pendências são apagadas ao bloquear a conversa, ao revogar a mensagem ou em “Desconectar e apagar tudo”, e pendências antigas expiram em 30 dias.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>4. Serviços terceiros (operadores) e agentes conectados</h2>
          <p>Dependendo da configuração deste servidor, os seguintes serviços podem participar estritamente das operações abaixo:</p>
          <ul>
            <li><strong>E-mail transacional:</strong> ${mailDisclosure()}</li>
            <li><strong>Transcrição de áudio (opcional):</strong> ${transcribeDisclosure(config)}</li>
            <li>Mídia sob demanda: imagem, vídeo, áudio, documento e figurinha só são baixados quando o assistente pede para ver ou transcrever, e apenas de conversas que você liberou. O arquivo é processado em memória temporária e descartado logo depois.</li>
            <li>Imagem ou PDF enviados: não ficam armazenados. O arquivo é verificado, imagens são reencodificadas em memória temporária para remover EXIF/GPS (WebP vira JPEG) e tudo é descartado em seguida; uploads temporários do fluxo em duas etapas ficam em tmpfs e são apagados após o uso.</li>
            <li><strong>Agentes de IA autorizados por você (OAuth 2.1):</strong> quando você clica em <em>Permitir</em> na tela de autorização OAuth, o agente passa a receber apenas os dados das conversas que você liberou. O tratamento posterior dessas informações pelo agente segue a política de privacidade do próprio provedor do agente que você escolheu.</li>
            <li><strong>Webhook de saída (opcional, configurado por você):</strong> quando ativado, envia à URL HTTPS pública que você cadastrou um aviso leve sem texto, legenda, mídia, telefone ou JID do remetente. O aviso contém <code>account_ref</code> opaco, <code>chat_id</code> no mesmo formato JID usado por <code>get_messages</code> e <code>list_chats</code>, <code>chat_name</code> (quando houver; nome só de telefone vira nulo), <code>is_group</code>, contagem de mensagens, horários da primeira e da última mensagem do lote, <code>mentions_me</code> e assinatura HMAC-SHA256. O filtro por tags, quando configurado, só envia avisos de conversas que tenham pelo menos uma das tags selecionadas, combinado com os demais filtros. Por padrão a chave <code>tags</code> não é enviada; se você ativar “Enviar nomes das tags no aviso”, o aviso inclui apenas os nomes ordenados das tags da conversa, sem ids nem cores — nomes de tags são metadados persistentes no Postgres e podem revelar informações sensíveis, por isso o envio é opcional e vem desligado. <code>chat_id</code> e <code>chat_name</code> são dados pessoais: vão somente para o receptor HTTPS que você cadastrou e nunca para o banco em texto claro nem para o histórico de entregas. Em conversas 1:1, o <code>chat_id</code> ainda costuma expor o telefone enquanto o identificador opaco por conversa não entra; o filtro por tags reduz quais conversas geram avisos, mas não elimina essa exposição. O receptor precisa ser HTTPS público; endereços locais, privados ou reservados são recusados, redirecionamentos não são seguidos e o DNS é revalidado antes de cada envio. As mensagens são agrupadas em janela fixa de 60 segundos por conversa, contada da primeira mensagem do lote, sem que mensagens seguintes reiniciem ou estendam o prazo. Se, antes de uma nova tentativa, o envio de nomes for desligado ou os nomes no corpo deixarem de corresponder às tags atuais da conversa, a tentativa é cancelada sem enviar nome antigo. A assinatura confere com HMAC-SHA256 de <code>timestamp</code> + ponto + corpo bruto usando o segredo <code>whsec_</code> exibido uma única vez, com janela de replay de 300 segundos. Revogar um agente não remove o webhook, que pertence à conta.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>5. Segurança técnica</h2>
          <p>Utilizamos criptografia autenticada <strong>AES-256-GCM</strong> com vetor aleatório por mensagem, hashes <strong>SHA-256</strong> para segredos, cookies <code>HttpOnly</code> + <code>SameSite=Lax</code> (e <code>Secure</code> em HTTPS), OAuth 2.1 com PKCE <strong>S256</strong> e validação de assinatura HMAC nos webhooks. Mais detalhes estão em <a href="/seguranca">Segurança &amp; Arquitetura</a>.</p>
        </section>

        <section class="doc-section">
          <h2>6. Seus direitos (LGPD) e exclusão imediata</h2>
          <p>Você pode exercer seus direitos de confirmação, acesso, correção, revogação de consentimento e eliminação de dados diretamente pelo painel ou entrando em contato em <a href="mailto:${esc(config.privacyContactEmail)}">${esc(config.privacyContactEmail)}</a>:</p>
          <ul>
            <li><strong>Revogar agente:</strong> na aba <em>Agentes</em> do painel, encerre imediatamente os tokens OAuth de qualquer cliente conectado. Revogar um agente não apaga o webhook de saída, que pertence à conta.</li>
            <li><strong>Limpar cache:</strong> na aba <em>Privacidade &amp; Dados</em>, apague todo o conteúdo das mensagens em cache mantendo o aparelho conectado (a referência técnica das conversas liberadas permanece).</li>
            <li><strong>Desconectar e apagar tudo agora:</strong> apaga o cache de mensagens, faz logout no WhatsApp, remove a integração não oficial e exclui do banco local suas conversas, incluindo as referências técnicas de sincronização (persistidas e pendentes), histórico de envio, feedbacks enviados, a configuração e o histórico de entregas do webhook de saída, tokens OAuth e vínculo de aparelho. Entregas pendentes do webhook são canceladas. Também apaga suas tags e o filtro de tags do webhook.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>7. Bases legais</h2>
          <p>O tratamento de dados ocorre principalmente mediante <strong>execução de contrato / serviço solicitado por você</strong> (art. 7º, V da LGPD) e <strong>consentimento explícito</strong> (art. 7º, I) ao parear o número e autorizar agentes OAuth, além de <strong>legítimo interesse de segurança e prevenção a abuso</strong> (art. 7º, IX) nas travas técnicas de envio.</p>
        </section>

        <div class="row-between" style="padding-top:0.5rem;border-top:1px solid var(--line);">
          <a class="btn btn-secondary btn-sm" href="/seguranca">Ver arquitetura de segurança</a>
          <a class="btn btn-primary btn-sm" href="${isLoggedIn ? "/?tab=privacidade" : "/login"}">${isLoggedIn ? "Gerenciar meus dados" : "Entrar na conta"}</a>
        </div>
      </article>
    </div>`;

  return publicLayout({
    title: "Política de Privacidade",
    path: "/privacidade",
    description: "Política de Privacidade do Zapiro em conformidade com a LGPD: armazenamento, criptografia, retenção e exclusão.",
    active: "privacy",
    isLoggedIn,
    config,
    body,
  });
}

export function termsPage(config: AppConfig, isLoggedIn = false): string {
  const updated = "20 de dezembro de 2026";
  const body = `
    <div class="doc-wrap">
      <article class="doc-card">
        <div class="stack-sm">
          <span class="badge badge-navy" style="width:fit-content;">Uso consciente e transparente</span>
          <h1>Termos de Uso</h1>
          <p class="doc-meta">Última atualização: ${updated} · Responsável: <strong>${esc(config.controllerName)}</strong> · Contato: <a href="mailto:${esc(config.privacyContactEmail)}">${esc(config.privacyContactEmail)}</a></p>
        </div>

        <section class="doc-section" id="api-nao-oficial">
          <h2>1. Uso de API não oficial e risco de bloqueio do número</h2>
          <div class="callout callout-warn" role="note">
            ${ICONS.alert}
            <div>
              <strong>Leia com atenção antes de parear seu número</strong>
              O Zapiro é um produto independente e <strong>não possui qualquer afiliação, parceria, patrocínio ou endosso da Meta Platforms, Inc. ou do WhatsApp LLC</strong>. A conexão é realizada por meio de uma integração <strong>não oficial</strong> baseada no protocolo do WhatsApp Web.
            </div>
          </div>
          <p>Ao conectar seu número de WhatsApp, você reconhece e concorda que:</p>
          <ul>
            <li>O uso de clientes e integrações não oficiais pode contrariar os Termos de Serviço do WhatsApp / Meta.</li>
            <li><strong>Existe risco real de desconexão, limitação temporária, verificação adicional ou banimento permanente do número</strong> conectado, mesmo em uso moderado.</li>
            <li>O ${esc(config.controllerName)} <strong>não garante</strong> disponibilidade ininterrupta da sessão do WhatsApp nem se responsabiliza por suspensões, bloqueios ou perda de acesso aplicados pela Meta.</li>
            <li><strong>Recomendação de segurança:</strong> avalie cuidadosamente antes de conectar um número crítico de trabalho; mantenha as permissões de envio restritas apenas a conversas necessárias e evite qualquer padrão repetitivo ou automatizado em massa.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>2. Escopo do serviço</h2>
          <p>O Zapiro foi projetado para uso pessoal e produtivo como uma <strong>caixa de entrada consultável</strong> para assistentes e agentes de IA, com conexão segura via OAuth 2.1. Ele não é um sistema de disparo em massa, CRM, chatbot comercial nem ferramenta de marketing não solicitado.</p>
          <ul>
            <li>Cada conta (e-mail) pode conectar <strong>apenas 1 número de WhatsApp</strong>.</li>
            <li>Para proteger seu número e terceiros, o servidor aplica travas fixas: envio apenas em chats marcados como <em>Ler e enviar</em>, somente para conversas já existentes no histórico e limite de até <strong>5 destinatários</strong> para a mesma mensagem em uma janela de 24 horas.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>3. Responsabilidades do usuário</h2>
          <ul>
            <li>Você é o único responsável por quais conversas libera para leitura ou envio e por revisar as ações do agente de IA que conectar à sua conta.</li>
            <li>Você declara ter autorização e base legal para tratar mensagens e contatos da conta conectada, respeitando a privacidade de terceiros e a legislação aplicável (incluindo LGPD e Marco Civil da Internet).</li>
            <li>É proibido utilizar o serviço para spam, assédio, golpes, envio de conteúdo ilegal ou contorno das travas técnicas de segurança.</li>
          </ul>
        </section>

        <section class="doc-section">
          <h2>4. Limitação de responsabilidade</h2>
          <p>O serviço é fornecido "no estado em que se encontra". Embora adotemos boas práticas de criptografia e controle de acesso, não nos responsabilizamos por: (i) bloqueios ou restrições impostos pela Meta/WhatsApp; (ii) respostas geradas ou ações executadas por agentes de IA externos autorizados por você; (iii) falhas decorrentes de indisponibilidade de terceiros (provedores de e-mail, transcrição ou WhatsApp).</p>
        </section>

        <section class="doc-section">
          <h2>5. Encerramento e apagamento</h2>
          <p>Você pode encerrar o uso a qualquer momento usando o botão <strong>Desconectar e apagar tudo agora</strong> dentro do painel. O serviço também pode ser suspenso ou encerrado caso identifique uso abusivo que coloque em risco a infraestrutura ou outros usuários.</p>
        </section>

        <section class="doc-section">
          <h2>6. Alterações e contato</h2>
          <p>Estes termos podem ser atualizados periodicamente para refletir melhorias de segurança ou exigências legais, sempre indicando a data de atualização acima. Dúvidas podem ser enviadas para <a href="mailto:${esc(config.privacyContactEmail)}">${esc(config.privacyContactEmail)}</a>.</p>
        </section>

        <div class="row-between" style="padding-top:0.5rem;border-top:1px solid var(--line);">
          <a class="btn btn-secondary btn-sm" href="/privacidade">Ver Política de Privacidade</a>
          <a class="btn btn-primary btn-sm" href="${isLoggedIn ? "/" : "/login"}">${isLoggedIn ? "Voltar ao painel" : "Entrar na conta"}</a>
        </div>
      </article>
    </div>`;

  return publicLayout({
    title: "Termos de Uso",
    path: "/termos",
    description: "Termos de Uso do Zapiro, incluindo aviso transparente sobre uso de API não oficial e risco de bloqueio do número.",
    active: "terms",
    isLoggedIn,
    config,
    body,
  });
}

export function securityPage(config: AppConfig, isLoggedIn = false): string {
  const body = `
    <div class="doc-wrap">
      <article class="doc-card">
        <div class="stack-sm">
          <span class="badge badge-navy" style="width:fit-content;">Arquitetura verificável</span>
          <h1>Segurança &amp; Arquitetura</h1>
          <p class="doc-meta">Resumo técnico fiel ao código em execução — sem promessas vagas. Última atualização: 1 de janeiro de 2027.</p>
        </div>

        <p>Projetamos o Zapiro para reduzir ao mínimo a superfície de risco: o agente de IA nunca recebe sua sessão do WhatsApp, nunca vê sua chave de criptografia e nunca tem permissão para mudar regras de acesso.</p>

        <div class="doc-table-wrap">
          <table class="doc-table">
            <thead>
              <tr><th>Camada</th><th>Proteção implementada</th></tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Criptografia de texto</strong></td>
                <td>AES-256-GCM com IV aleatório de 12 bytes e tag de autenticação por mensagem (<code>v1.iv.tag.ciphertext</code>). Chaves mantidas em variável de ambiente dedicada.</td>
              </tr>
              <tr>
                <td><strong>Mensagens e referência de sincronização</strong></td>
                <td>O conteúdo das mensagens fica somente na memória temporária (Redis sem persistência), criptografado com AES-256-GCM e TTL de 1 hora, 6 horas, 24 horas, 3 dias, 5 dias ou 7 dias. Prazos maiores mantêm mais conteúdo na memória temporária. No Postgres fica apenas a referência técnica criptografada (AES-256-GCM) da mensagem mais recente de cada conversa liberada (identificador, direção e horário, nunca conteúdo), usada para pedir histórico; se a mensagem chegar antes de a conversa existir, a referência fica pendente, também criptografada, até a conversa ser criada. Conversas bloqueadas não guardam essa referência e ela e as pendências são apagadas ao bloquear/revogar ou em “Desconectar e apagar tudo”; pendências antigas expiram em 30 dias.</td>
              </tr>
              <tr>
                <td><strong>Mídia e áudios</strong></td>
                <td>Nenhum arquivo de áudio, imagem, vídeo ou documento é persistido. O download ocorre só quando o assistente pede (tool <code>get_media</code>) e só em conversas liberadas. O processamento fica em memória temporária; vídeo pode usar arquivo temporário que é apagado ao terminar. No envio (tools <code>send_media</code> e <code>prepare_media_upload</code>), a imagem ou o PDF não é guardado: é verificado, a imagem é reencodificada em memória temporária para remover EXIF/GPS (WebP vira JPEG) e descartado; o upload em duas etapas usa tmpfs temporário apagado em seguida. Os buffers são zerados. ${securityMediaTranscription(config)}</td>
              </tr>
              <tr>
                <td><strong>Autenticação do painel</strong></td>
                <td>Login sem senha com código de 6 dígitos / link mágico (expira em 15 min, uso único, salvo como hash SHA-256). Cookie de sessão <code>HttpOnly</code>, <code>SameSite=Lax</code> e <code>Secure</code> em HTTPS.</td>
              </tr>
              <tr>
                <td><strong>Autenticação do agente de IA</strong></td>
                <td>OAuth 2.1 com PKCE <strong>S256 obrigatório</strong>, Dynamic Client Registration, tokens opacos de 1 hora (refresh de 30 dias) guardados apenas como hash SHA-256 e revogáveis no painel.</td>
              </tr>
              <tr>
                <td><strong>Isolamento das ferramentas do agente</strong></td>
                <td>São 12 tools: <code>list_tags</code>, <code>manage_tags</code>, <code>tag_chats</code>, <code>list_chats</code>, <code>get_messages</code>, <code>search_messages</code>, <code>send_message</code>, <code>send_media</code>, <code>prepare_media_upload</code>, <code>sync_chat_history</code>, <code>get_media</code> e <code>send_feedback</code>. Nenhuma tool consegue alterar permissões ou modo da conta; tags servem apenas para organização.</td>
              </tr>
              <tr>
                <td><strong>Travas fixas de envio</strong></td>
                <td>(1) Chat explicitamente em <em>Ler e enviar</em>; (2) chat já existente no histórico; (3) limite máximo de 5 destinatários distintos para a mesma mensagem normalizada em 24 horas; (4) para imagem/PDF, no máximo 5 conversas para o mesmo arquivo final em 24 horas, 10 envios de mídia por hora e 30 por dia, só em chats <em>Ler e enviar</em>; imagens até 5 MB (reencodificadas, sem EXIF/GPS; WebP vira JPEG) e PDF até 10 MB.</td>
              </tr>
              <tr>
                <td><strong>Isolamento de rede</strong></td>
                <td>No deploy recomendado via Docker Compose, apenas o serviço <code>app</code> fica exposto atrás de HTTPS. A integração não oficial, os dois bancos Postgres e o Redis (somente em memória) ficam apenas na rede interna.</td>
              </tr>
              <tr>
                <td><strong>Tags de conversas e grupos</strong></td>
                <td>Metadados persistentes no Postgres (nome, cor, vínculos por hash HMAC-SHA256, aliases LID/telefone em hash e filtro do webhook), sem conteúdo de mensagem nem telefone em texto claro. Sobrevivem à limpeza do cache temporário e são apagados em “Desconectar e apagar tudo”. O assistente só altera tags conforme as permissões e o filtro do webhook; excluir tag usada no filtro é sempre recusado, e a opção que libera alterações do assistente no filtro vem desligada por padrão.</td>
              </tr>
              <tr>
                <td><strong>Webhooks internos</strong></td>
                <td>Cada conta possui uma chave própria, e cada webhook é autenticado por assinatura HMAC-SHA256 em tempo constante (<code>timingSafeEqual</code>), sem segredo na URL.</td>
              </tr>
              <tr>
                <td><strong>Webhook de saída</strong></td>
                <td>Opcional e por conta. Envia somente metadados sem conteúdo (<code>account_ref</code> opaco, <code>chat_id</code> no formato das tools, <code>chat_name</code>, <code>is_group</code>, contagem, horários e <code>mentions_me</code>) para uma URL HTTPS pública cadastrada pelo usuário. Nunca envia texto, legenda, mídia, telefone ou JID do remetente nem e-mail da conta. O filtro por tags (até 40 tags, qualquer uma delas) combina por E com os outros filtros e é reavaliado a cada tentativa; o envio dos nomes das tags no aviso é opt-in e desligado por padrão, nunca inclui ids nem cores, e <code>webhook.test</code> nunca leva <code>tags</code>. Nomes de tags são metadados persistentes no Postgres e nunca vão para o histórico de entregas, logs ou telemetria; em conversas 1:1 o <code>chat_id</code> ainda pode expor o telefone enquanto o identificador opaco por conversa não for implementado. Excluir tag usada no filtro é recusado no painel e pelo assistente, e permitir que o assistente altere vínculos de tags do filtro vem desligado por padrão. A validação HTTPS e o bloqueio de IP local, privado, reservado, loopback, link-local, multicast, IPv4-mapped e IPv6 com zona são refeitos ao salvar e antes de cada tentativa, inclusive retentativas e teste; o DNS é resolvido de novo a cada envio e a conexão usa lookup preso aos IPs validados (proteção contra DNS rebinding), sem seguir redirecionamentos (3xx é falha), com timeout de 5 s e corpo de resposta não lido além de um teto curto e nunca gravado. O segredo <code>whsec_</code> usa 32 bytes aleatórios, fica só criptografado (AES-256-GCM) e aparece uma única vez. As mensagens são agrupadas em janela fixa de 60 s por conversa, contada da primeira mensagem do lote, sem que mensagens seguintes reiniciem ou estendam o prazo. Os cabeçalhos incluem <code>X-Zapiro-Event</code>, <code>X-Zapiro-Delivery</code>, <code>X-Zapiro-Timestamp</code> e <code>X-Zapiro-Signature</code> (formato Stripe: <code>t=&lt;segundos Unix&gt;,v1=&lt;HMAC-SHA256 hex&gt;</code> de <code>t</code> + ponto + corpo bruto, janela de replay de 300 s). O payload nunca é gravado; o histórico guarda no máximo 20 entregas por conta, e “Desconectar e apagar tudo” cancela entregas pendentes e apaga configuração, histórico, tags e filtro de tags.</td>
              </tr>
              <tr>
                <td><strong>Privacidade no navegador</strong></td>
                <td>Zero fontes externas (sem Google Fonts), zero analytics de terceiros, zero CDN de scripts. Todo CSS e JS é servido localmente pelo próprio app.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <section class="doc-section">
          <h2>Comportamento padrão das permissões</h2>
          <ul>
            <li><strong>Conversas individuais novas:</strong> iniciam em <em>Só leitura</em> (envio sempre bloqueado). Você pode bloquear qualquer contato, liberar o envio ou mudar o modo da conta para <em>Só o que eu liberar</em>.</li>
            <li><strong>Grupos novos:</strong> iniciam em <em>Só leitura</em>, como as conversas individuais. Você pode bloquear um grupo ou liberar o envio quando quiser.</li>
            <li><strong>Envio em lote:</strong> propositalmente desabilitado. Ativar envio requer uma ação individual sua em cada conversa.</li>
          </ul>
        </section>

        ${unofficialApiCallout(true)}

        <div class="row-between" style="padding-top:0.5rem;border-top:1px solid var(--line);">
          <a class="btn btn-secondary btn-sm" href="/privacidade">Política de Privacidade</a>
          <a class="btn btn-primary btn-sm" href="${isLoggedIn ? "/?tab=privacidade" : "/login"}">${isLoggedIn ? "Ver meus dados no painel" : "Começar agora"}</a>
        </div>
      </article>
    </div>`;

  return publicLayout({
    title: "Segurança e Arquitetura",
    path: "/seguranca",
    description: "Detalhes técnicos de criptografia AES-256-GCM, OAuth 2.1 PKCE, descarte de áudio e travas de envio do Zapiro.",
    active: "security",
    isLoggedIn,
    config,
    body,
  });
}
