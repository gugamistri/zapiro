import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { landingPage } from "../src/views/public.js";

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://127.0.0.1:3333",
  MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
  TRANSCRIBE_PROVIDER: "none",
});

const html = landingPage(config);
const text = visibleText(html);

// Com a transcrição ativa no servidor, o card de áudio também aparece.
const htmlWithTranscription = landingPage({ ...config, transcribeProvider: "deepgram" });
const textWithTranscription = visibleText(htmlWithTranscription);

function visibleText(source: string): string {
  return source
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ");
}

function extractMediaBlock(css: string, query: string, containing: string): string {
  let from = 0;
  while (from < css.length) {
    const start = css.indexOf(`@media (${query})`, from);
    if (start === -1) break;
    const open = css.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) throw new Error(`Bloco @media (${query}) sem fechamento`);
    const block = css.slice(start, end + 1);
    if (block.includes(containing)) return block;
    from = end + 1;
  }
  throw new Error(`Bloco @media (${query}) contendo ${containing} não encontrado`);
}

describe("landing: guia de uso do assistente (#como-usar)", () => {
  it("coloca a seção depois de Como conectar, antes do aviso de serviço independente e do FAQ", () => {
    const sectionStart = html.indexOf('<section class="section usage-guide" id="como-usar"');
    expect(sectionStart).toBeGreaterThan(-1);
    const connectStart = html.indexOf("Como conectar");
    const calloutStart = html.indexOf("Serviço independente");
    const faqStart = html.indexOf("Perguntas frequentes");

    expect(connectStart).toBeGreaterThan(-1);
    expect(calloutStart).toBeGreaterThan(-1);
    expect(faqStart).toBeGreaterThan(-1);
    expect(sectionStart).toBeGreaterThan(connectStart);
    expect(sectionStart).toBeLessThan(calloutStart);
    expect(calloutStart).toBeLessThan(faqStart);
  });

  it("mantém a ordem do topo: hero, vitrine de assistentes, Por que usar e Como conectar", () => {
    const indexes = [
      html.indexOf("Seu WhatsApp conectado ao seu assistente de IA."),
      html.indexOf('class="assistants-showcase"'),
      html.indexOf("Por que usar"),
      html.indexOf("Como conectar"),
      html.indexOf('id="como-usar"'),
    ];
    for (const index of indexes) expect(index).toBeGreaterThan(-1);
    expect([...indexes].sort((a, b) => a - b)).toEqual(indexes);
  });

  it("inclui a âncora #como-usar antes da seção e deixa a seção focável", () => {
    const linkIndex = html.indexOf('href="#como-usar"');
    const sectionIndex = html.indexOf('id="como-usar"');
    expect(linkIndex).toBeGreaterThan(-1);
    expect(linkIndex).toBeLessThan(sectionIndex);
    expect(text).toContain("Já conectou? Veja o que pedir ao seu assistente");
    expect(html).toMatch(/<section[^>]*class="[^"]*usage-guide[^"]*"[^>]*id="como-usar"[^>]*tabindex="-1"/);
    expect(html).not.toContain('<h3 class="usage-subtitle">Na prática, o que pedir ao seu assistente</h3>');
    expect(html).toContain('<p class="usage-subtitle">Na prática, o que pedir ao seu assistente</p>');
  });

  it("traz os 6 casos de uso ativos com exemplos de pedido em linguagem natural", () => {
    expect(text).toContain("Como usar");
    expect(text).toContain("O que pedir ao seu assistente");
    expect(text).toContain("Na prática, o que pedir ao seu assistente");
    expect(text).toContain("Depois de conectar, é só conversar com seu assistente em linguagem natural");

    // Títulos dos 6 casos de uso sempre ativos
    expect(text).toContain("Resumir conversas e grupos");
    expect(text).toContain("Buscar recados, links ou decisões");
    expect(text).toContain("Puxar histórico mais antigo sob demanda");
    expect(text).toContain("Ler imagens, PDFs e vídeos");
    expect(textWithTranscription).toContain("Ler imagens, PDFs, áudios e vídeos");
    expect(text).toContain("Enviar imagens e PDFs");
    expect(text).toContain("Redigir e enviar mensagens");
    expect(html.match(/<li class="card usage-item">/g)).toHaveLength(6);

    // 1. Resumo de conversas ou grupo específico, com nomes legíveis e menções
    expect(text).toContain("Cada e-mail pode conectar 1 número de WhatsApp.");
    expect(text).toContain("Resuma minhas últimas conversas do WhatsApp.");
    expect(text).toContain("O que rolou hoje no grupo da família?");
    expect(text).toContain("identifica quem escreveu pelo nome");
    expect(text).toContain("quem mencionou você");

    // 2. Busca de recados, links ou decisões
    expect(text).toContain("Procure o link da reunião que o João mandou.");
    expect(text).toContain("Qual foi a decisão sobre o orçamento no grupo do projeto?");

    // 3. Histórico sob demanda: retenção de 1h, 6h, 24h (padrão), 3 dias, 5 dias ou 7 dias e 1 hora em memória
    expect(text).toContain("1 hora, 6 horas, 24 horas (padrão), 3 dias, 5 dias ou 7 dias");
    expect(text).toContain("Quanto maior o prazo, mais conteúdo fica retido na memória temporária.");
    expect(text).toMatch(/1 hora[^.]*memória temporária/);
    expect(text).toContain("Preciso de mensagens mais antigas do grupo X, pode buscar o histórico anterior?");

    // 4. Leitura de mídia sob demanda: imagens, figurinhas, PDFs, vídeo e memória temporária
    expect(text).toContain("imagens e figurinhas");
    expect(text).toContain("PDFs (até 10 MB e no máximo 30 páginas");
    expect(text).toContain("quadros de vídeo");
    expect(text).toContain("só em memória temporária e descartados em seguida");
    expect(text).toContain("Resuma o PDF que o João mandou.");
    expect(text).toContain("Mande esta imagem para a Ana.");

    // 5. Envio de imagens e PDFs somente em "Ler e enviar", com link alternativo
    expect(text).toContain("imagens JPEG, PNG ou WebP de até 5 MB e PDFs de até 10 MB");
    expect(text).toContain("somente para conversas liberadas como “Ler e enviar”");
    expect(text).toContain("O assistente é orientado a confirmar com você antes de enviar");
    expect(text).toContain("link para você escolher o arquivo no painel");
    expect(text).toContain("apagado do Zapiro logo após o envio");
    expect(text).toContain("remove das imagens os metadados, como localização (EXIF/GPS)");
    expect(text).toContain("os PDFs são enviados como estão");

    // 6. Envio somente em "Ler e enviar", um a um, sem lote
    expect(text).toContain("Escreva uma resposta para a Ana confirmando o horário de amanhã.");
    expect(text).toContain("Ler e enviar");
    expect(text).toContain("sem envio em lote");
    expect(text).toContain("um a um");
    expect(text).toContain("O assistente é orientado a confirmar com você antes de cada envio.");
  });

  it("mostra a transcrição de áudio só quando a transcrição está ativa no servidor", () => {
    expect(text).not.toContain("Também transcreve áudios");
    expect(text).not.toContain("Transcreva e resuma o áudio que a Maria mandou.");
    expect(text).not.toContain("transcreve só o início e avisa");
    expect(textWithTranscription).toContain("Ler imagens, PDFs, áudios e vídeos");
    expect(textWithTranscription).toContain("Também transcreve áudios, incluindo o dos vídeos");
    expect(textWithTranscription).toContain("Transcreva e resuma o áudio que a Maria mandou.");
    expect(textWithTranscription).toContain("transcreve só o início e avisa");
    expect(textWithTranscription).toContain("o áudio é enviado a um serviço externo");
    const localText = visibleText(landingPage({ ...config, transcribeUrl: "http://transcribe:8000" }));
    expect(localText).toContain("Também transcreve áudios, incluindo o dos vídeos");
    expect(localText).not.toContain("o áudio é enviado a um serviço externo");
    expect(textWithTranscription).not.toContain("primeiros minutos");
    expect(htmlWithTranscription.match(/<li class="card usage-item">/g)).toHaveLength(6);
    expect(textWithTranscription).not.toMatch(/Deepgram|Whisper/i);

    const openaiText = visibleText(landingPage({ ...config, transcribeProvider: "openai" }));
    expect(openaiText).toContain("Também transcreve áudios, incluindo o dos vídeos");
    expect(openaiText).toContain("transcreve só o início e avisa");
  });

  it("explica os 3 níveis de permissão e o padrão de grupos novos", () => {
    expect(text).toContain("Permissões na prática");
    expect(text).toContain("Bloqueado");
    expect(text).toContain("O assistente não vê nada dessa conversa.");
    expect(text).toContain("Só leitura");
    expect(text).toContain("Padrão em conversas individuais e grupos novos");
    expect(text).toContain("Ler e enviar");
    expect(text).toContain("Você libera um a um");
    expect(text).toContain("nas abas Contatos e Grupos do painel");
    expect(text).not.toContain("aba Conversas");
    expect(html).toContain("<h4>Bloqueado</h4>");
    expect(html).toContain("<h4>Só leitura</h4>");
    expect(html).toContain("<h4>Ler e enviar</h4>");
    expect(html).toContain("usage-perm-blocked");
    expect(html).toContain("usage-perm-read");
    expect(html).toContain("usage-perm-reply");
  });

  it("não usa jargão ou rótulos proibidos e não carrega fontes/CDNs externos", () => {
    expect(text).not.toContain("Ler e responder");
    expect(text).not.toMatch(/\bMCP\b/);
    expect(text).not.toMatch(/\bRAM\b/);
    expect(text.toLowerCase()).not.toContain("webhook");
    expect(html).not.toMatch(/fonts\.googleapis|cdn\./i);
  });

  it("inclui FAQ de feedback e mantém a lista de perguntas enxuta", () => {
    expect(text).toContain("Como enviar feedback?");
    expect(text).toContain("Peça ao seu assistente para enviar sua opinião sobre o Zapiro ou use o formulário de feedback do painel.");
    expect(text).toContain("não inclua conteúdo das suas conversas");
  });

  it("garante quebra de linha nos balões de pedido e destaque dos links", () => {
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.usage-prompt\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.usage-jump a\s*\{[^}]*text-decoration:\s*underline/);
    expect(css).toMatch(/body:not\(\.login-body\)\s+\.usage-perms-lead a\s*\{[^}]*text-decoration:\s*underline/);
    expect(css).toMatch(/body:not\(\.login-body\)\s+\.usage-subtitle\s*\{[^}]*margin:\s*0 0 1rem/);
    expect(css).toMatch(/\.usage-perm-title h4\s*\{[^}]*font-size:\s*inherit/);
  });

  it("compensa o cabeçalho sticky no scroll até #como-usar, inclusive no mobile", () => {
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.usage-guide,\s*#como-usar\s*\{[^}]*scroll-margin-top:\s*4\.75rem/);
    const mobile640 = extractMediaBlock(css, "max-width: 640px", ".usage-grid");
    expect(mobile640).toMatch(/\.usage-guide,\s*#como-usar\s*\{[^}]*scroll-margin-top:\s*7rem/);
    expect(mobile640).not.toContain("@media (max-width: 980px)");
  });

  it("empilha as grades do guia no breakpoint correto e mantém o grid de uso equilibrado", () => {
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.usage-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    const tablet980 = extractMediaBlock(css, "max-width: 980px", ".usage-perm-grid");
    expect(tablet980).toMatch(/\.usage-perm-grid\s*\{[^}]*grid-template-columns:\s*1fr/);
    const mobile640 = extractMediaBlock(css, "max-width: 640px", ".usage-grid");
    expect(mobile640).toMatch(/\.usage-grid\s*\{[^}]*grid-template-columns:\s*1fr/);
  });
});
