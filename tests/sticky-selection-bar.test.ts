import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const web = readFileSync(new URL("../src/web.ts", import.meta.url), "utf8");

interface Rule {
  selector: string;
  body: string;
  media: string | null;
  order: number;
}

/** Parser mínimo de CSS: regras simples e um nível de @media. */
function parseRules(source: string): Rule[] {
  const rules: Rule[] = [];
  let order = 0;
  const walk = (text: string, media: string | null) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open === -1) break;
      const head = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (head.startsWith("@media")) walk(body, head);
      else if (!head.startsWith("@")) {
        for (const selector of head.split(",").map((s) => s.trim())) rules.push({ selector, body, media, order: order++ });
      }
      i = j;
    }
  };
  walk(source, null);
  return rules;
}

const rules = parseRules(css);

function declarations(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of body.split(";")) {
    const idx = part.indexOf(":");
    if (idx === -1) continue;
    map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return map;
}

/** Último valor declarado para a propriedade em regras cujo seletor é exatamente `selector`. */
function lastValue(selector: string, prop: string, mediaFilter: (m: string | null) => boolean = () => true): string | undefined {
  let value: string | undefined;
  for (const rule of rules) {
    if (rule.selector !== selector || !mediaFilter(rule.media)) continue;
    const v = declarations(rule.body).get(prop);
    if (v !== undefined) value = v;
  }
  return value;
}

const isBase = (m: string | null) => m === null;
const isMobile = (m: string | null) => m === null || /max-width:\s*640px/.test(m);

describe("Barra de seleção fixa no topo ao rolar (Contatos e Grupos)", () => {
  it("mantém a barra de seleção como primeiro filho da lista, oculta sem seleção", () => {
    const start = web.indexOf('<div class="wa-shell"');
    const sidebar = web.indexOf('<aside class="wa-sidebar"', start);
    const bar = web.indexOf('<div class="bulk-bar" id="bulk-bar"', sidebar);
    expect(start).toBeGreaterThan(-1);
    expect(bar).toBeGreaterThan(sidebar);
    // Nada entre a abertura da sidebar e a barra.
    expect(web.slice(web.indexOf(">", sidebar) + 1, bar).trim()).toBe("");
    expect(web.slice(bar, web.indexOf(">", bar))).toContain(" hidden");
  });

  it("usa position: sticky com top abaixo do cabeçalho fixo, no desktop e no mobile", () => {
    expect(lastValue(".bulk-bar", "position", isBase)).toBe("sticky");
    expect(lastValue(".bulk-bar", "position", isMobile)).toBe("sticky");
    expect(lastValue(".app-topbar", "position")).toBe("sticky");

    const desktopTop = Number.parseFloat(lastValue(".bulk-bar", "top", isBase) ?? "");
    const mobileTop = Number.parseFloat(lastValue(".bulk-bar", "top", isMobile) ?? "");
    // Cabeçalho do painel: ~60,5px no desktop e ~104,75px até 640px (navegação em duas linhas).
    expect(desktopTop).toBe(60.5);
    expect(mobileTop).toBe(104.75);
  });

  it("fica acima das linhas e checkboxes, mas abaixo do cabeçalho, com fundo opaco", () => {
    const z = Number.parseInt(lastValue(".bulk-bar", "z-index") ?? "", 10);
    const headerZ = Number.parseInt(lastValue(".app-topbar", "z-index") ?? "", 10);
    const checkZ = Number.parseInt(lastValue(".chat-check", "z-index") ?? "0", 10);
    expect(z).toBeGreaterThan(checkZ);
    expect(z).toBeLessThan(headerZ);

    const bg = lastValue(".bulk-bar", "background") ?? lastValue(".bulk-bar", "background-color") ?? "";
    expect(bg).toMatch(/^#[0-9a-f]{6}$/i);
    expect(lastValue(".bulk-bar", "box-shadow") ?? "").not.toBe("");
    expect(lastValue(".bulk-bar", "border-bottom") ?? "").not.toBe("");
  });

  it("não deixa espaço quando nada está selecionado", () => {
    expect(lastValue(".bulk-bar[hidden]", "display")).toBe("none");
  });

  it("nenhum ancestral da barra cria contêiner de rolagem que quebre o sticky", () => {
    const ancestors = [".wa-sidebar", ".wa-shell", ".app-main", "main", "body", "html", "html, body"];
    const breaksSticky = /^(hidden|auto|scroll)$/;
    for (const rule of rules) {
      if (!ancestors.includes(rule.selector)) continue;
      // body.modal-open só vale com modal aberto; não é o seletor exato.
      const d = declarations(rule.body);
      for (const prop of ["overflow", "overflow-x", "overflow-y"]) {
        const v = d.get(prop);
        if (v === undefined) continue;
        expect(breaksSticky.test(v.split(/\s+/)[0]), `${rule.selector} { ${prop}: ${v} }`).toBe(false);
      }
      for (const prop of ["transform", "filter", "perspective", "contain", "will-change"]) {
        const v = d.get(prop);
        if (v !== undefined) expect(v, `${rule.selector} { ${prop}: ${v} }`).toBe("none");
      }
    }
    expect(lastValue(".wa-shell", "overflow")).toBe("clip");
  });
});
