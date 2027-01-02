import { describe, expect, it } from "vitest";
import {
  isBlockedOutboundWebhookIp,
  OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES,
  OutboundWebhookUrlError,
  parseOutboundWebhookUrl,
  resolveOutboundWebhookUrl,
} from "../src/outbound-webhook-url.js";

async function urlError(promise: Promise<unknown> | (() => unknown)): Promise<OutboundWebhookUrlError> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    if (error instanceof OutboundWebhookUrlError) return error;
    throw error;
  }
  throw new Error("esperava erro de URL");
}

describe("validação de URL do webhook de saída", () => {
  it("recusa vazia, longa demais, não HTTPS, credenciais e URL inválida com mensagens exatas", async () => {
    expect((await urlError(() => parseOutboundWebhookUrl(""))).message).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.empty);
    expect((await urlError(() => parseOutboundWebhookUrl("   "))).message).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.empty);
    expect((await urlError(() => parseOutboundWebhookUrl(`https://example.com/${"a".repeat(2050)}`))).message).toBe(
      OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.tooLong,
    );
    for (const raw of ["http://example.com/hook", "javascript:alert(1)", "file:///etc/passwd", "/relativo"]) {
      expect((await urlError(() => parseOutboundWebhookUrl(raw))).message).toBe(
        OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.notHttps,
      );
    }
    for (const raw of ["https://user:pass@example.com/hook", "https://user@example.com/hook", "https://@example.com/hook"]) {
      expect((await urlError(() => parseOutboundWebhookUrl(raw))).message).toBe(
        OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.credentials,
      );
    }
    for (const raw of ["https://", "https://exa mple.com/hook"]) {
      expect((await urlError(() => parseOutboundWebhookUrl(raw))).message).toBe(
        OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.invalid,
      );
    }
  });

  it("recusa hosts locais/internos e nomes sem ponto", async () => {
    for (const raw of [
      "https://localhost/hook",
      "https://api.localhost/hook",
      "https://printer.local/hook",
      "https://service.internal/hook",
      "https://intranet/hook",
      "https://example.com./hook",
    ]) {
      const fn = () => parseOutboundWebhookUrl(raw);
      if (raw === "https://example.com./hook") {
        // Ponto final no domínio é normalizado; o importante é não passar como host local.
        expect(parseOutboundWebhookUrl(raw).hostname).toBe("example.com");
        continue;
      }
      expect((await urlError(fn)).message).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked);
    }
  });

  it("bloqueia todas as faixas IPv4 e IPv6 exigidas, incluindo IPv4-mapped e compatível", async () => {
    const blockedV4 = [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "169.254.10.20",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blockedV4) {
      expect(isBlockedOutboundWebhookIp(ip), ip).toBe(true);
      expect((await urlError(() => parseOutboundWebhookUrl(`https://${ip}/hook`))).message).toBe(
        OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked,
      );
    }
    const blockedV6 = [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::127.0.0.1",
      "::7f00:1",
      "fe80::1%eth0",
    ];
    for (const ip of blockedV6) {
      expect(isBlockedOutboundWebhookIp(`[${ip}]`), ip).toBe(true);
    }
    expect((await urlError(() => parseOutboundWebhookUrl("https://[::ffff:127.0.0.1]/hook"))).message).toBe(
      OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked,
    );
    expect((await urlError(() => parseOutboundWebhookUrl("https://[::ffff:7f00:1]/hook"))).message).toBe(
      OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked,
    );
    expect((await urlError(() => parseOutboundWebhookUrl("https://[fd00::1]/hook"))).message).toBe(
      OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked,
    );
  });

  it("aceita IP público literal e normaliza IDN antes de resolver", async () => {
    expect(parseOutboundWebhookUrl("https://93.184.216.34/hook").literalIp).toBe("93.184.216.34");
    expect(parseOutboundWebhookUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/hook").literalIp).toBe(
      "2606:2800:220:1:248:1893:25c8:1946",
    );
    let resolvedHost = "";
    const resolved = await resolveOutboundWebhookUrl("https://münich.example/hook", {
      resolver: async (hostname) => {
        resolvedHost = hostname;
        return ["93.184.216.34"];
      },
    });
    expect(resolvedHost).toBe("xn--mnich-kva.example");
    expect(resolved.addresses).toEqual(["93.184.216.34"]);
  });

  it("recusa DNS que resolve para IP privado, misto ou falha, cobrindo rebinding", async () => {
    expect(
      (await urlError(() => resolveOutboundWebhookUrl("https://hooks.example/hook", {
        resolver: async () => ["127.0.0.1"],
      }))).message,
    ).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked);
    expect(
      (await urlError(() => resolveOutboundWebhookUrl("https://hooks.example/hook", {
        resolver: async () => ["93.184.216.34", "10.0.0.5"],
      }))).message,
    ).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked);
    expect(
      (await urlError(() => resolveOutboundWebhookUrl("https://hooks.example/hook", {
        resolver: async () => [{ address: "::ffff:7f00:1", family: 6 }],
      }))).message,
    ).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked);
    expect(
      (await urlError(() => resolveOutboundWebhookUrl("https://hooks.example/hook", {
        resolver: async () => {
          throw new Error("ENOTFOUND");
        },
      }))).message,
    ).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.dns);
    expect(
      (await urlError(() => resolveOutboundWebhookUrl("https://hooks.example/hook", {
        resolver: async () => [],
      }))).message,
    ).toBe(OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.dns);

    // DNS muda entre salvar e enviar: cada resolução é validada do zero.
    let current = ["93.184.216.34"];
    const resolver = async () => current;
    expect((await resolveOutboundWebhookUrl("https://hooks.example/hook", { resolver })).addresses).toEqual([
      "93.184.216.34",
    ]);
    current = ["169.254.169.254"];
    expect((await urlError(() => resolveOutboundWebhookUrl("https://hooks.example/hook", { resolver }))).message).toBe(
      OUTBOUND_WEBHOOK_URL_ERROR_MESSAGES.blocked,
    );
  });
});
