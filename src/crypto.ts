import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function randomId(): string {
  return randomBytes(16).toString("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function encryptText(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

export function decryptText(key: Buffer, payload: string): string {
  const [version, ivB64, tagB64, dataB64] = payload.split(".");
  if (version !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("payload criptografado inválido");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

export function pkceChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * Identificador opaco e determinístico para usar no HTML no lugar do JID.
 * O telefone real nunca chega ao navegador nem em atributos data-*.
 */
/**
 * Hash determinístico com chave (HMAC-SHA256) usado como chave de busca no lugar
 * do JID/telefone em texto claro. Sem a MESSAGE_ENCRYPTION_KEY não dá para
 * enumerar telefones a partir do banco.
 */
export function keyedHash(key: Buffer, namespace: string, value: string): string {
  return createHmac("sha256", key).update(`${namespace}:${value}`).digest("hex");
}

export function opaqueId(key: Buffer, namespace: string, value: string): string {
  return createHmac("sha256", key).update(`${namespace}:${value}`).digest("base64url").slice(0, 16);
}
