import { describe, expect, it } from "vitest";
import { createWuzapiClient, WuzapiError } from "../src/wuzapi.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clientReturning(status: number, body: unknown) {
  const calls: string[] = [];
  const fakeFetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return jsonResponse(status, body);
  }) as typeof fetch;
  return { client: createWuzapiClient("http://wuzapi.test", "admin", fakeFetch), calls };
}

describe("healthCheck()", () => {
  it("consulta /health sem token administrativo e ignora o corpo", async () => {
    const seen: { url?: string; method?: string; auth?: string } = {};
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.url = String(url);
      seen.method = init?.method;
      seen.auth = headers.get("authorization") ?? undefined;
      return jsonResponse(200, { success: true, data: { users: [{ token: "não deve vazar" }] } });
    }) as typeof fetch;

    const client = createWuzapiClient("http://wuzapi.test", "admin-secret", fakeFetch);

    await expect(client.healthCheck(1000)).resolves.toBeUndefined();
    expect(seen).toEqual({
      url: "http://wuzapi.test/health",
      method: "GET",
      auth: undefined,
    });
  });

  it("lança WuzapiError quando /health não responde 2xx", async () => {
    const { client } = clientReturning(503, { success: false, error: "unavailable" });
    const error = await client.healthCheck(1000).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WuzapiError);
    expect((error as WuzapiError).status).toBe(503);
    expect((error as WuzapiError).path).toBe("/health");
  });
});

describe("connect() idempotente", () => {
  it("ignora 409 already connected", async () => {
    const { client, calls } = clientReturning(409, { success: false, error: "already connected" });
    await expect(client.connect("tok")).resolves.toBeUndefined();
    expect(calls.some((url) => url.endsWith("/session/connect"))).toBe(true);
  });

  it("ignora 409 already logged in", async () => {
    const { client } = clientReturning(409, { success: false, error: "already logged in" });
    await expect(client.connect("tok")).resolves.toBeUndefined();
  });

  it("lança WuzapiError em HTTP 500", async () => {
    const { client } = clientReturning(500, { success: false, error: "boom" });
    const error = await client.connect("tok").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WuzapiError);
    expect((error as WuzapiError).status).toBe(500);
    expect((error as WuzapiError).path).toBe("/session/connect");
  });

  it("lança WuzapiError em HTTP 401", async () => {
    const { client } = clientReturning(401, { success: false, error: "unauthorized" });
    const error = await client.connect("tok").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(WuzapiError);
    expect((error as WuzapiError).status).toBe(401);
  });
});
