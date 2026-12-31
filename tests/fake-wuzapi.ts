import type { HistorySyncRequest, MediaDescriptor, MediaKind, UnavailableMessageRequest, WuzapiClient, WuzContact, WuzConversation, WuzGroup, WuzGroupInfo } from "../src/wuzapi.js";

export class FakeWuzapi implements WuzapiClient {
  users = new Map<string, { id: string; token: string }>();
  loggedIn = false;
  connected = false;
  jid: string | null = null;
  lastPairPhone: string | null = null;
  sent: Array<{ phone: string; body: string }> = [];
  mediaSent: Array<{
    phone: string;
    kind: "image" | "document";
    mime: string;
    byteLength: number;
    caption: string;
    fileName: string | null;
  }> = [];
  get sentMedia() {
    return this.mediaSent;
  }
  downloads = 0;
  lastAudio: Buffer | null = null;
  mediaByKind = new Map<MediaKind, Buffer>();
  lastDownload: { kind: MediaKind; media: MediaDescriptor } | null = null;
  loggedOut = false;
  deleted: string[] = [];
  conversationsList: WuzConversation[] = [];
  groupsList: WuzGroup[] = [];
  listGroupsCalls = 0;
  contactsList: WuzContact[] = [];
  listContactsCalls = 0;
  lidByPhone = new Map<string, string>();
  getLidCalls: string[] = [];
  audioBytes = Buffer.from("fake-audio-bytes-UNIQUE");
  healthCheckCalls = 0;
  healthCheckError: unknown = null;

  async healthCheck(): Promise<void> {
    this.healthCheckCalls += 1;
    if (this.healthCheckError) throw this.healthCheckError;
  }
  async createUser(input: { name: string; token: string; webhook?: string; hmacKey?: string }): Promise<{ id: string }> {
    const id = String(this.users.size + 1);
    this.users.set(input.token, { id, token: input.token });
    if (input.webhook !== undefined) this.webhooks.set(input.token, input.webhook);
    if (input.hmacKey !== undefined) this.webhookHmacKeys.set(input.token, input.hmacKey);
    return { id };
  }
  async deleteUserFull(id: string): Promise<void> {
    this.deleted.push(id);
  }
  webhooks = new Map<string, string>();
  webhookHmacKeys = new Map<string, string>();
  webhookWrites = 0;
  async setWebhook(token?: string, webhookUrl?: string): Promise<void> {
    this.webhookWrites += 1;
    if (token !== undefined && webhookUrl !== undefined) this.webhooks.set(token, webhookUrl);
  }
  async setWebhookHmac(token: string, hmacKey: string): Promise<void> {
    this.webhookWrites += 1;
    this.webhookHmacKeys.set(token, hmacKey);
  }
  async getWebhookSecurity(token: string): Promise<{ webhook: string; hmacConfigured: boolean }> {
    return { webhook: this.webhooks.get(token) ?? "", hmacConfigured: this.webhookHmacKeys.has(token) };
  }
  historyDisabled: string[] = [];
  async disableHistory(token: string): Promise<void> { this.historyDisabled.push(token); }
  historySyncEnsured: string[] = [];
  async ensureHistorySyncSubscription(token: string): Promise<boolean> { this.historySyncEnsured.push(token); return false; }
  historyRequests: Array<{ token: string } & HistorySyncRequest> = [];
  historyRequestError: unknown = null;
  onHistoryRequest: ((input: HistorySyncRequest) => void | Promise<void>) | null = null;
  async requestHistorySync(token: string, input: HistorySyncRequest): Promise<void> {
    this.historyRequests.push({ token, ...input });
    if (this.historyRequestError) throw this.historyRequestError;
    if (this.onHistoryRequest) await this.onHistoryRequest(input);
  }
  unavailableRequests: Array<{ token: string } & UnavailableMessageRequest> = [];
  unavailableRequestError: unknown = null;
  onUnavailableRequest:
    | ((input: UnavailableMessageRequest, requestId: string) => void | string | null | Promise<void | string | null>)
    | null = null;
  async requestUnavailableMessage(token: string, input: UnavailableMessageRequest): Promise<string | null> {
    this.unavailableRequests.push({ token, ...input });
    if (this.unavailableRequestError) throw this.unavailableRequestError;
    const defaultRequestId = `unavailable-${this.unavailableRequests.length}`;
    if (this.onUnavailableRequest) {
      const result = await this.onUnavailableRequest(input, defaultRequestId);
      if (typeof result === "string" || result === null) return result;
    }
    return defaultRequestId;
  }
  async connect(): Promise<void> {
    this.connected = true;
  }
  async disconnect(): Promise<void> {
    this.connected = false;
  }
  async logout(): Promise<void> {
    this.loggedOut = true;
    this.loggedIn = false;
    this.connected = false;
  }
  async status(): Promise<{ connected: boolean; loggedIn: boolean; jid?: string | null }> {
    return { connected: this.connected, loggedIn: this.loggedIn, jid: this.jid };
  }
  async qr(): Promise<string | null> {
    return "data:image/png;base64,aaa";
  }
  async pairPhone(_token: string, phone: string): Promise<string> {
    this.lastPairPhone = phone;
    return "ABCD1234";
  }
  async conversations(): Promise<WuzConversation[]> {
    return this.conversationsList;
  }
  async listGroups(): Promise<WuzGroup[]> {
    this.listGroupsCalls += 1;
    return this.groupsList;
  }
  groupInfos = new Map<string, WuzGroupInfo>();
  groupInfoCalls: string[] = [];
  async getGroupInfo(_token: string, groupJid: string): Promise<WuzGroupInfo | null> {
    this.groupInfoCalls.push(groupJid);
    return this.groupInfos.get(groupJid) ?? null;
  }
  async listContacts(): Promise<WuzContact[]> {
    this.listContactsCalls += 1;
    return this.contactsList;
  }
  async getLidForPhone(_token: string, phone: string): Promise<string | null> {
    this.getLidCalls.push(phone);
    return this.lidByPhone.get(phone) ?? null;
  }
  async sendText(_token: string, input: { phone: string; body: string }): Promise<{ id: string }> {
    this.sent.push({ phone: input.phone, body: input.body });
    return { id: `out-${this.sent.length}` };
  }
  async sendImage(
    _token: string,
    input: { phone: string; image: string; caption?: string },
  ): Promise<{ id: string }> {
    if (!input.image.startsWith("data:image/")) throw new Error("Imagem precisa usar data URL data:image/...");
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(input.image);
    const mime = match?.[1] ?? "image/jpeg";
    const encoded = match?.[2] ?? "";
    const bytes = Buffer.from(encoded, "base64");
    const byteLength = bytes.length;
    bytes.fill(0);
    this.mediaSent.push({
      phone: input.phone,
      kind: "image",
      mime,
      byteLength,
      caption: input.caption ?? "",
      fileName: null,
    });
    return { id: `out-${this.sent.length + this.mediaSent.length}` };
  }
  async sendDocument(
    _token: string,
    input: { phone: string; document: string; fileName: string; mimeType: string; caption?: string },
  ): Promise<{ id: string }> {
    if (!input.document.startsWith("data:application/pdf")) {
      throw new Error("Documento precisa usar data URL data:application/pdf...");
    }
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(input.document);
    const mime = input.mimeType || match?.[1] || "application/pdf";
    const encoded = match?.[2] ?? "";
    const bytes = Buffer.from(encoded, "base64");
    const byteLength = bytes.length;
    bytes.fill(0);
    this.mediaSent.push({
      phone: input.phone,
      kind: "document",
      mime,
      byteLength,
      caption: input.caption ?? "",
      fileName: input.fileName,
    });
    return { id: `out-${this.sent.length + this.mediaSent.length}` };
  }
  async downloadMedia(_token: string, kind: MediaKind, media: MediaDescriptor): Promise<Buffer> {
    this.downloads += 1;
    this.lastDownload = { kind, media };
    const bytes = this.mediaByKind.get(kind) ?? (kind === "audio" ? this.audioBytes : Buffer.from("fake-media"));
    this.lastAudio = Buffer.from(bytes);
    return kind === "audio" ? this.lastAudio : Buffer.from(bytes);
  }
  async downloadAudio(token: string, media: MediaDescriptor): Promise<Buffer> {
    return this.downloadMedia(token, "audio", media);
  }
}
