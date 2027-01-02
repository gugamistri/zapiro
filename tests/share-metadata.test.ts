import { readFileSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestAuth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { migrate, type Db } from "../src/db.js";
import { Store } from "../src/store.js";
import { createTranscriber } from "../src/transcribe.js";
import { landingPage, privacyPage, securityPage, termsPage } from "../src/views/public.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const BASE = "https://zapiro.app";
const OG_IMAGE = `${BASE}/assets/og-zapiro.jpg`;

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: BASE,
  MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
  TRANSCRIBE_PROVIDER: "none",
});

function meta(html: string, attr: "property" | "name", key: string): string[] {
  const escapedKey = key.replace(/[.*+?^${}()|[]\]/g, "\\$&");
  const re = new RegExp(`<meta ${attr}="${escapedKey}" content="([^"]*)">`, "g");
  return [...html.matchAll(re)].map((m) => m[1]!);
}

function canonical(html: string): string[] {
  return [...html.matchAll(/<link rel="canonical" href="([^"]*)">/g)].map((m) => m[1]!);
}

function title(html: string): string {
  return html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
}

const pages = [
  {
    path: "/",
    html: landingPage(config),
    title: "Zapiro — Seu WhatsApp no seu assistente de IA",
    description: "Resuma conversas, leia imagens e PDFs e responda no WhatsApp com sua IA. Grátis no 1º número.",
  },
  {
    path: "/seguranca",
    html: securityPage(config),
    title: "Segurança e Arquitetura — Zapiro",
    description: "Detalhes técnicos de criptografia AES-256-GCM, OAuth 2.1 PKCE, descarte de áudio e travas de envio do Zapiro.",
  },
  {
    path: "/privacidade",
    html: privacyPage(config),
    title: "Política de Privacidade — Zapiro",
    description: "Política de Privacidade do Zapiro em conformidade com a LGPD: armazenamento, criptografia, retenção e exclusão.",
  },
  {
    path: "/termos",
    html: termsPage(config),
    title: "Termos de Uso — Zapiro",
    description: "Termos de Uso do Zapiro, incluindo aviso transparente sobre uso de API não oficial e risco de bloqueio do número.",
  },
];

describe("metadados de compartilhamento das páginas públicas", () => {
  for (const page of pages) {
    it(`${page.path} emite canonical, Open Graph e Twitter Cards com URLs absolutas`, () => {
      const url = `${BASE}${page.path}`;
      expect(title(page.html)).toBe(page.title);
      expect(meta(page.html, "name", "description")).toEqual([page.description]);
      expect(canonical(page.html)).toEqual([url]);

      expect(meta(page.html, "property", "og:type")).toEqual(["website"]);
      expect(meta(page.html, "property", "og:site_name")).toEqual(["Zapiro"]);
      expect(meta(page.html, "property", "og:locale")).toEqual(["pt_BR"]);
      expect(meta(page.html, "property", "og:url")).toEqual([url]);
      expect(meta(page.html, "property", "og:title")).toEqual([page.title]);
      expect(meta(page.html, "property", "og:description")).toEqual([page.description]);
      expect(meta(page.html, "property", "og:image")).toEqual([OG_IMAGE]);
      expect(meta(page.html, "property", "og:image:secure_url")).toEqual([OG_IMAGE]);
      expect(meta(page.html, "property", "og:image:type")).toEqual(["image/jpeg"]);
      expect(meta(page.html, "property", "og:image:width")).toEqual(["1200"]);
      expect(meta(page.html, "property", "og:image:height")).toEqual(["630"]);
      expect(meta(page.html, "property", "og:image:alt")).toHaveLength(1);

      expect(meta(page.html, "name", "twitter:card")).toEqual(["summary_large_image"]);
      expect(meta(page.html, "name", "twitter:title")).toEqual([page.title]);
      expect(meta(page.html, "name", "twitter:description")).toEqual([page.description]);
      expect(meta(page.html, "name", "twitter:image")).toEqual([OG_IMAGE]);
      expect(meta(page.html, "name", "twitter:image:alt")).toHaveLength(1);
    });

    it(`${page.path} tem og:title e og:description curtos, não vazios e distintos`, () => {
      const ogTitle = meta(page.html, "property", "og:title")[0] ?? "";
      const ogDescription = meta(page.html, "property", "og:description")[0] ?? "";
      expect(ogTitle.trim().length).toBeGreaterThan(0);
      expect(ogDescription.trim().length).toBeGreaterThan(0);
      // WhatsApp corta títulos longos e descrições acima de ~2 linhas.
      expect(ogTitle.length).toBeLessThanOrEqual(60);
      expect(ogDescription.length).toBeLessThanOrEqual(120);
      expect(ogDescription).not.toBe(ogTitle);
    });
  }

  it("a landing usa título com a marca primeiro e descrição que não repete o título", () => {
    const html = landingPage(config);
    const ogTitle = meta(html, "property", "og:title")[0]!;
    const ogDescription = meta(html, "property", "og:description")[0]!;
    expect(ogTitle.startsWith("Zapiro")).toBe(true);
    expect(ogDescription.startsWith("Resuma conversas")).toBe(true);
    expect(html).not.toContain("always-on:");
  });

  it("omite og:image:secure_url quando a base pública é http", () => {
    const httpConfig = { ...config, publicBaseUrl: "http://localhost:3000" };
    const html = landingPage(httpConfig);
    expect(meta(html, "property", "og:image")).toEqual(["http://localhost:3000/assets/og-zapiro.jpg"]);
    expect(meta(html, "property", "og:image:secure_url")).toEqual([]);
    expect(canonical(html)).toEqual(["http://localhost:3000/"]);
  });

  it("escapa valores de atributos nos metadados", () => {
    const html = landingPage({ ...config, publicBaseUrl: 'https://zapiro.app"><script>' });
    expect(html).not.toContain('"><script>');
    expect(meta(html, "property", "og:url")[0]).toContain("&quot;&gt;&lt;script&gt;");
  });
});

/** Lê largura/altura de um JPEG percorrendo os marcadores SOF. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error("não é JPEG");
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) throw new Error("marcador JPEG inválido");
    const marker = buf[offset + 1]!;
    const length = buf.readUInt16BE(offset + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof) {
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  throw new Error("SOF não encontrado");
}

describe("imagem og:image do Zapiro", () => {
  const file = "public/assets/og-zapiro.jpg";

  it("existe, é JPEG 1200×630 e tem menos de 300 KB (limite do WhatsApp)", () => {
    const buf = readFileSync(file);
    expect(buf.subarray(0, 3).toString("hex")).toBe("ffd8ff");
    expect(jpegSize(buf)).toEqual({ width: 1200, height: 630 });
    expect(statSync(file).size).toBeLessThan(300 * 1024);
  });
});

let server: Server | null = null;
const openDbs: Db[] = [];

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  const pending = openDbs.splice(0);
  await Promise.allSettled(pending.map((db) => db.close()));
});

describe("entrega pública da og:image e das páginas", () => {
  async function start() {
    const db: Db = await createPgliteDb();
    openDbs.push(db);
    await migrate(db);
    const wuz = new FakeWuzapi();
    const store = new Store(db, config, wuz, createTranscriber(config));
    server = createServer(createApp({ config, store, auth: createTestAuth() }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return (path: string) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
        (resolve, reject) => {
          const req = httpRequest({ host: "127.0.0.1", port, path, headers: { host: "zapiro.app" } }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
            );
          });
          req.on("error", reject);
          req.end();
        },
      );
  }

  it("GET /assets/og-zapiro.jpg responde 200 image/jpeg sem autenticação", async () => {
    const get = await start();
    const res = await get("/assets/og-zapiro.jpg");
    expect(res.status).toBe(200);
    expect(String(res.headers["content-type"])).toMatch(/^image\/jpeg/);
    expect(String(res.headers["cache-control"] ?? "")).toMatch(/public/);
    expect(res.headers.location).toBeUndefined();
    expect(jpegSize(res.body)).toEqual({ width: 1200, height: 630 });
  });

  it("GET / (deslogado) e subpáginas servem os metadados de compartilhamento", async () => {
    const get = await start();
    for (const page of pages) {
      const res = await get(page.path);
      expect(res.status).toBe(200);
      const html = res.body.toString("utf8");
      expect(meta(html, "property", "og:url")).toEqual([`${BASE}${page.path}`]);
      expect(meta(html, "property", "og:image")).toEqual([OG_IMAGE]);
    }
  });
});
