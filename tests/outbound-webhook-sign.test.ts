import { createHmac, timingSafeEqual } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildMessageReceivedPayload,
  buildWebhookTestPayload,
  generateOutboundWebhookSecret,
  maskOutboundWebhookSecret,
  signOutboundWebhook,
} from "../src/outbound-webhook.js";

describe("segredo, assinatura e payload do webhook de saída", () => {
  it("gera segredo whsec_ com 32 bytes em base64url e máscara com só os 4 últimos", () => {
    const secret = generateOutboundWebhookSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(secret.slice("whsec_".length), "base64url")).toHaveLength(32);
    expect(generateOutboundWebhookSecret()).not.toBe(secret);
    const masked = maskOutboundWebhookSecret(secret);
    expect(masked).toBe(`whsec_…${secret.slice(-4)}`);
    expect(masked).not.toBe(secret);
    expect(masked).not.toContain(secret.slice(6, 20));
  });

  it("assina t=<segundos>,v1= com HMAC-SHA256 de t + ponto + corpo bruto e confere com timingSafeEqual", () => {
    const secret = generateOutboundWebhookSecret();
    const timestamp = "1767270000";
    const body = JSON.stringify({ event: "webhook.test", delivery_id: "abc" });
    const signature = signOutboundWebhook(secret, timestamp, body);
    const expected = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
    expect(signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(signature).toBe(expected);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    expect(a.length).toBe(b.length);
    expect(timingSafeEqual(a, b)).toBe(true);
    expect(signOutboundWebhook(secret, "1767270001", body)).not.toBe(signature);
    expect(signOutboundWebhook(secret, timestamp, `${body} `)).not.toBe(signature);
    expect(signOutboundWebhook(generateOutboundWebhookSecret(), timestamp, body)).not.toBe(signature);
  });

  it("monta message.received mínimo, sem conteúdo, mídia, remetente ou e-mail", () => {
    const payload = buildMessageReceivedPayload({
      deliveryId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      accountRef: "opaco",
      chatId: "120363000000000001@g.us",
      chatName: "Grupo",
      isGroup: true,
      messageCount: 3,
      firstMessageAt: "2027-01-01T12:00:00.000Z",
      lastMessageAt: "2027-01-01T12:00:12.000Z",
      mentionsMe: false,
    });
    expect(payload).toEqual({
      event: "message.received",
      delivery_id: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      account_ref: "opaco",
      chat_id: "120363000000000001@g.us",
      chat_name: "Grupo",
      is_group: true,
      message_count: 3,
      first_message_at: "2027-01-01T12:00:00.000Z",
      last_message_at: "2027-01-01T12:00:12.000Z",
      mentions_me: false,
    });
    const keys = Object.keys(payload).sort();
    expect(keys).toEqual([
      "account_ref",
      "chat_id",
      "chat_name",
      "delivery_id",
      "event",
      "first_message_at",
      "is_group",
      "last_message_at",
      "mentions_me",
      "message_count",
    ]);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("texto secreto");
    expect(serialized).not.toContain("@s.whatsapp.net");
    expect(serialized).not.toContain("from");
    expect(serialized).not.toContain("media");
  });

  it("monta webhook.test sem conversa, contagem ou conteúdo", () => {
    const payload = buildWebhookTestPayload({
      deliveryId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      accountRef: "opaco",
      sentAt: "2027-01-01T12:00:00.000Z",
    });
    expect(payload).toEqual({
      event: "webhook.test",
      delivery_id: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      account_ref: "opaco",
      sent_at: "2027-01-01T12:00:00.000Z",
    });
    expect(Object.keys(payload).sort()).toEqual(["account_ref", "delivery_id", "event", "sent_at"]);
  });
});
