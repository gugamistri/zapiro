import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireMediaSlot,
  longMediaNote,
  prepareAudioForTranscription,
  resetMediaSlotsForTests,
  transcriptionTimeoutMs,
  tryAcquireMediaSlot,
} from "../src/media.js";
import { classifyMcpResult } from "../src/mcp.js";

const ffmpegOk = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

afterEach(() => {
  resetMediaSlotsForTests();
});

describe("fila de mídia", () => {
  it("espera um slot livre e segue em FIFO quando ele é liberado", async () => {
    const first = tryAcquireMediaSlot();
    const second = tryAcquireMediaSlot();
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    const order: string[] = [];
    const a = acquireMediaSlot("user-a", 2_000).then((release) => {
      order.push("a");
      return release;
    });
    const b = acquireMediaSlot("user-b", 2_000).then((release) => {
      order.push("b");
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(order).toEqual([]);
    first!();
    const releaseA = await a;
    expect(releaseA).toBeTruthy();
    expect(order).toEqual(["a"]);
    second!();
    const releaseB = await b;
    expect(releaseB).toBeTruthy();
    expect(order).toEqual(["a", "b"]);
    releaseA!();
    releaseB!();
  });

  it("devolve ocupado quando a espera estoura", async () => {
    const first = tryAcquireMediaSlot();
    const second = tryAcquireMediaSlot();
    const started = Date.now();
    const waited = await acquireMediaSlot("user-a", 80);
    expect(waited).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
    first!();
    second!();
  });

  it("limita a fila a 4 esperas e a 3 por usuário", async () => {
    const first = tryAcquireMediaSlot();
    const second = tryAcquireMediaSlot();
    const queued = [
      acquireMediaSlot("user-a", 2_000),
      acquireMediaSlot("user-a", 2_000),
      acquireMediaSlot("user-a", 2_000),
    ];
    await expect(acquireMediaSlot("user-a", 2_000)).resolves.toBeNull();
    queued.push(acquireMediaSlot("user-b", 2_000));
    await expect(acquireMediaSlot("user-c", 2_000)).resolves.toBeNull();
    // Cada slot liberado passa para o próximo da fila; liberar o recebido destrava o seguinte.
    first!();
    second!();
    const releases = [];
    for (const pending of queued) {
      const release = await pending;
      releases.push(release);
      release?.();
    }
    expect(releases.every(Boolean)).toBe(true);
  });
});

describe("limite de duração da transcrição", () => {
  let dir = "";
  let tone = Buffer.alloc(0);

  beforeAll(() => {
    if (!ffmpegOk) return;
    dir = mkdtempSync(join(tmpdir(), "zapiro-duration-"));
    const file = join(dir, "tone.ogg");
    execFileSync(
      "ffmpeg",
      ["-y", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:a", "libopus", file],
      { stdio: "ignore" },
    );
    tone = readFileSync(file);
  });

  it("usa a duração declarada e corta só o começo quando passa do teto", async () => {
    if (!ffmpegOk) return;
    const prepared = await prepareAudioForTranscription(tone, "audio/ogg", 133, 2);
    expect(prepared.trimmed).toBe(true);
    expect(prepared.mimeType).toBe("audio/wav");
    expect(prepared.note).toBe(longMediaNote(2, 133));
    expect(prepared.note).toContain("Áudio longo: transcrevi os primeiros");
    expect(prepared.note).toContain("de 2,2 min");
    const seconds = (prepared.audio.length - 44) / (16_000 * 2);
    expect(seconds).toBeGreaterThan(1.5);
    expect(seconds).toBeLessThan(2.6);
    expect(prepared.timeoutMs).toBe(transcriptionTimeoutMs(2));
    prepared.audio.fill(0);
  });

  it("não corta quando a duração declarada cabe no teto", async () => {
    if (!ffmpegOk) return;
    const prepared = await prepareAudioForTranscription(tone, "audio/ogg", 4, 75);
    expect(prepared.trimmed).toBe(false);
    expect(prepared.audio).toBe(tone);
    expect(prepared.note).toBeNull();
    expect(prepared.timeoutMs).toBe(75_000);
  });

  it("mede com ffprobe só quando a duração declarada não veio", async () => {
    if (!ffmpegOk) return;
    const prepared = await prepareAudioForTranscription(tone, "audio/ogg", undefined, 2);
    expect(prepared.trimmed).toBe(true);
    expect(prepared.durationSeconds).toBeGreaterThan(3.5);
    expect(prepared.note).toMatch(/Áudio longo: transcrevi os primeiros/);
    prepared.audio.fill(0);
  });

  it("timeout proporcional fica entre 75 s e 120 s", () => {
    expect(transcriptionTimeoutMs(5)).toBe(75_000);
    expect(transcriptionTimeoutMs(75)).toBe(120_000);
    expect(transcriptionTimeoutMs(undefined)).toBe(120_000);
  });

  it("classifica timeout de transcrição como media_timeout", () => {
    const result = classifyMcpResult("get_media", {
      isError: true,
      content: [{ type: "text", text: "A transcrição desta mídia demorou demais e foi interrompida. Tente de novo em instantes." }],
    });
    expect(result.errorCode).toBe("media_timeout");
  });
});

import { afterAll, beforeEach } from "vitest";
import { migrate, type Db } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { MemoryMessageCache } from "../src/message-cache.js";
import { startPhonePairing } from "../src/pairing.js";
import { Store } from "../src/store.js";
import { createTranscriber, type Transcriber } from "../src/transcribe.js";
import { FakeWuzapi } from "./fake-wuzapi.js";
import { createPgliteDb } from "./pglite-db.js";

const LIA = "5511911111111@s.whatsapp.net";

describe("get_media com áudio longo", () => {
  let db: Db;
  let wuz: FakeWuzapi;
  let tone = Buffer.alloc(0);
  let dir = "";

  beforeAll(() => {
    if (!ffmpegOk) return;
    dir = mkdtempSync(join(tmpdir(), "zapiro-long-audio-"));
    const file = join(dir, "tone.ogg");
    execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:a", "libopus", file], { stdio: "ignore" });
    tone = readFileSync(file);
  });

  beforeEach(async () => {
    db = await createPgliteDb();
    await migrate(db);
    wuz = new FakeWuzapi();
    wuz.audioBytes = tone;
  });

  afterEach(async () => {
    const current = db as Db | undefined;
    db = undefined as unknown as Db;
    await current?.close();
  });

  afterAll(() => undefined);

  async function setup(transcriber: Transcriber, seconds: number | undefined) {
    const config = loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "http://127.0.0.1",
      MESSAGE_ENCRYPTION_KEY: "a".repeat(64),
      TRANSCRIBE_URL: "http://speaches.test",
      TRANSCRIBE_MAX_SECONDS: "20",
    });
    const store = new Store(db, config, wuz, createTranscriber(config, transcriber), new MemoryMessageCache());
    const user = await store.ensureUser("longo@example.com");
    await startPhonePairing(store, store.config, user.id, "5511999999999");
    wuz.loggedIn = true;
    wuz.connected = true;
    await db.query("UPDATE wa_accounts SET status = 'connected' WHERE user_id = $1", [user.id]);
    const audio: Record<string, unknown> = {
      url: "https://mmg.whatsapp.net/a",
      directPath: "/v/a",
      mediaKey: "a2V5",
      fileSha256: "c2hh",
      fileEncSha256: "ZW5j",
      mimetype: "audio/ogg",
      fileLength: 1200,
    };
    if (seconds !== undefined) audio.seconds = seconds;
    await store.ingestWebhookEvent(user.id, {
      Info: {
        ID: "aud-longo",
        Chat: LIA,
        Sender: LIA,
        IsGroup: false,
        IsFromMe: false,
        PushName: "Lia",
        Timestamp: new Date().toISOString(),
      },
      Message: { audioMessage: audio },
    });
    return { store, user };
  }

  it("corta pelo seconds declarado e avisa o trecho transcrito", async () => {
    if (!ffmpegOk) return;
    let seenTimeout: number | undefined;
    let seenBytes = 0;
    const { store, user } = await setup(async (audio, _mime, options) => {
      seenTimeout = options?.timeoutMs;
      seenBytes = audio.length;
      return "trecho inicial";
    }, 133);
    const analysis = await store.analyzeChatMedia(user.id, LIA, "aud-longo", {});
    expect(analysis.text).toContain("Transcrição (pt): trecho inicial");
    expect(analysis.text).toMatch(/Áudio longo: transcrevi os primeiros .* de 2,2 min/);
    expect(seenTimeout).toBe(75_000);
    const seconds = (seenBytes - 44) / (16_000 * 2);
    expect(seconds).toBeGreaterThan(3.5);
    expect(seconds).toBeLessThan(4.6);
  });

  it("timeout do transcritor vira mensagem específica", async () => {
    if (!ffmpegOk) return;
    const { store, user } = await setup(async () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    }, 4);
    await expect(store.analyzeChatMedia(user.id, LIA, "aud-longo", {})).rejects.toThrow(
      "A transcrição desta mídia demorou demais e foi interrompida.",
    );
  });
});
