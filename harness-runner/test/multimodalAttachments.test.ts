import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  hasWavAudio,
  hasWavHeader,
  inspectCodexAudioFile,
  isAudioWebm,
  isOggAudio,
  mp3FrameAt,
  resolveAudioMimeType,
  resolveImageMimeType,
  sniffImageMimeTypeFromBytes,
  validateCodexAudioFile,
} from "../src/core/mediaAttachments.js";
import { ProcessLedger } from "../src/core/processLedger.js";
import { AntigravityDriver } from "../src/drivers/antigravity/antigravityDriver.js";
import {
  ClaudeDriver,
  type ClaudeQueryHandle,
  type ClaudeQueryInvocation,
} from "../src/drivers/claude/claudeDriver.js";
import { CodexDriver } from "../src/drivers/codex/codexDriver.js";
import { OpenCodeDriver } from "../src/drivers/opencode/opencodeDriver.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgy = path.join(here, "helpers", "fakeAgy.mjs");

// --- Real minimal binary media fixtures ---

// Minimal valid 1x1 PNG header + bytes
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
const VALID_WEBP = Buffer.from("RIFF\x14\x00\x00\x00WEBPVP8 \x08\x00\x00\x00\x00\x00\x00\x00", "latin1");
const VALID_BMP = Buffer.concat([Buffer.from("BM", "latin1"), Buffer.alloc(16)]);

function makeValidWav(): Buffer {
  const dataBytes = Buffer.alloc(16, 0x01);
  const buf = Buffer.alloc(44 + dataBytes.length);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(36 + dataBytes.length, 4);
  buf.write("WAVE", 8, "latin1");
  buf.write("fmt ", 12, "latin1");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24); // 16kHz
  buf.writeUInt32LE(32000, 28); // byte rate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "latin1");
  buf.writeUInt32LE(dataBytes.length, 40);
  dataBytes.copy(buf, 44);
  return buf;
}

function makeValidMp3(withId3 = false): Buffer {
  // MPEG1 Layer III, 128 kbps, 44100 Hz, padding 0 -> frame length = floor((1152/8)*128000/44100) = 417 bytes
  const frame = Buffer.alloc(417);
  frame[0] = 0xff;
  frame[1] = 0xfb; // sync + MPEG1 + Layer III
  frame[2] = 0x90; // 128kbps (index 9) + 44100Hz (index 0)
  frame[3] = 0x00;
  if (!withId3) return frame;
  const tagBody = Buffer.alloc(20, 0x41);
  const id3 = Buffer.alloc(10);
  id3.write("ID3", 0, "latin1");
  id3[3] = 3; // ID3v2.3
  id3[9] = tagBody.length; // synchsafe size < 128
  return Buffer.concat([id3, tagBody, frame]);
}

function makeOggOpus(secondPageBos = false): Buffer {
  const payload1 = Buffer.from("OpusHead\x01\x01\x00\x00\x80\xbb\x00\x00\x00\x00\x00", "latin1");
  const page1 = Buffer.alloc(27 + 1 + payload1.length);
  page1.write("OggS", 0, "latin1");
  page1[4] = 0; // version
  page1[5] = 2; // BOS
  page1[26] = 1; // 1 segment
  page1[27] = payload1.length;
  payload1.copy(page1, 28);

  const page2 = Buffer.alloc(28);
  page2.write("OggS", 0, "latin1");
  page2[4] = 0;
  page2[5] = secondPageBos ? 2 : 0; // 2 = second BOS (could introduce video)
  page2[26] = 1;
  page2[27] = 0;
  return Buffer.concat([page1, page2]);
}

function mp4Box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

function makeMp4(handlerTypes: ReadonlyArray<"soun" | "vide">): Buffer {
  const ftyp = mp4Box("ftyp", Buffer.from("M4A \x00\x00\x00\x00M4A ", "latin1"));
  const mdat = mp4Box("mdat", Buffer.alloc(32));
  const traks = handlerTypes.map((handler) => {
    const hdlrBody = Buffer.alloc(16);
    hdlrBody.write(handler, 8, "latin1"); // offset 16 from box start -> 8 into body
    const mdia = mp4Box("mdia", mp4Box("hdlr", hdlrBody));
    return mp4Box("trak", mdia);
  });
  const moov = mp4Box("moov", Buffer.concat(traks));
  return Buffer.concat([ftyp, mdat, moov]);
}

function ebmlVint(value: number): Buffer {
  // Single-byte VINT for small values (< 127)
  return Buffer.from([0x80 | value]);
}

function ebmlEl(idBytes: readonly number[], body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), ebmlVint(body.length), body]);
}

function makeWebm(trackTypes: ReadonlyArray<number>): Buffer {
  const docType = ebmlEl([0x42, 0x82], Buffer.from("webm", "latin1"));
  const ebmlHeader = ebmlEl([0x1a, 0x45, 0xdf, 0xa3], docType);
  const entries = trackTypes.map((t) =>
    ebmlEl([0xae], ebmlEl([0x83], Buffer.from([t]))),
  );
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], Buffer.concat(entries));
  const segment = ebmlEl([0x18, 0x53, 0x80, 0x67], tracks);
  return Buffer.concat([ebmlHeader, segment]);
}

function waitForEvent(
  events: RunnerEventPayload[],
  predicate: (ev: RunnerEventPayload) => boolean,
  timeoutMs = 5_000,
): Promise<RunnerEventPayload> {
  return new Promise((resolve, reject) => {
    const existing = events.find(predicate);
    if (existing) {
      resolve(existing);
      return;
    }
    const start = Date.now();
    const interval = setInterval(() => {
      const found = events.find(predicate);
      if (found) {
        clearInterval(interval);
        resolve(found);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(interval);
        reject(
          new Error(`Timed out waiting for event. Seen: ${events.map((e) => e.kind).join(", ")}`),
        );
      }
    }, 10);
  });
}

describe("mediaAttachments sniffing and container validation", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-media-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("sniffs PNG, JPEG, GIF, WebP, and BMP magic bytes and rejects non-images", () => {
    expect(sniffImageMimeTypeFromBytes(VALID_PNG)).toBe("image/png");
    expect(sniffImageMimeTypeFromBytes(VALID_JPEG)).toBe("image/jpeg");
    expect(sniffImageMimeTypeFromBytes(VALID_GIF)).toBe("image/gif");
    expect(sniffImageMimeTypeFromBytes(VALID_WEBP)).toBe("image/webp");
    expect(sniffImageMimeTypeFromBytes(VALID_BMP)).toBe("image/bmp");
    expect(sniffImageMimeTypeFromBytes(Buffer.from("<svg></svg>"))).toBeNull();
    expect(sniffImageMimeTypeFromBytes(Buffer.from("plain text"))).toBeNull();
  });

  it("resolves declared or extension-inferred image/audio MIME types without overriding definite types", () => {
    expect(resolveImageMimeType({ name: "pic.png", mime_type: "application/octet-stream" })).toBe(
      "image/png",
    );
    expect(resolveImageMimeType({ name: "icon.svg", mime_type: "image/svg+xml" })).toBeNull();
    expect(resolveImageMimeType({ name: "fake.png", mime_type: "text/plain" })).toBeNull();
    expect(resolveAudioMimeType({ name: "clip.wav", mime_type: "application/octet-stream" })).toBe(
      "audio/wav",
    );
    expect(resolveAudioMimeType({ name: "note.m4a", mime_type: "video/mp4" })).toBe("audio/m4a");
  });

  it("validates WAV, MP3 (raw & ID3v2), Ogg, M4A, and WebM audio-only containers and rejects video tracks", async () => {
    const wav = makeValidWav();
    expect(hasWavHeader(wav, wav.length)).toBe(true);
    expect(hasWavAudio(wav)).toBe(true);
    expect(hasWavAudio(Buffer.from("not a wav"))).toBe(false);

    const mp3Raw = makeValidMp3(false);
    const mp3Id3 = makeValidMp3(true);
    expect(mp3FrameAt(mp3Raw, 0)?.offset).toBe(0);
    expect(mp3FrameAt(mp3Id3, 0)?.offset).toBe(30);

    const oggGood = makeOggOpus(false);
    const oggVideo = makeOggOpus(true);
    expect(isOggAudio(oggGood)).toBe(true);
    expect(isOggAudio(oggVideo)).toBe(false);

    const webmAudio = makeWebm([2]); // TrackType 2 = audio
    const webmVideo = makeWebm([2, 1]); // TrackType 1 = video
    expect(isAudioWebm(webmAudio)).toBe(true);
    expect(isAudioWebm(webmVideo)).toBe(false);

    const wavFile = path.join(tmpDir, "clip.wav");
    const mp3File = path.join(tmpDir, "clip.mp3");
    const m4aAudioFile = path.join(tmpDir, "voice.m4a");
    const m4aVideoFile = path.join(tmpDir, "video.m4a");
    const oggFile = path.join(tmpDir, "voice.ogg");
    const webmAudioFile = path.join(tmpDir, "voice.webm");
    const webmVideoFile = path.join(tmpDir, "video.webm");

    await fs.writeFile(wavFile, wav);
    await fs.writeFile(mp3File, mp3Id3);
    await fs.writeFile(m4aAudioFile, makeMp4(["soun"]));
    await fs.writeFile(m4aVideoFile, makeMp4(["soun", "vide"]));
    await fs.writeFile(oggFile, oggGood);
    await fs.writeFile(webmAudioFile, webmAudio);
    await fs.writeFile(webmVideoFile, webmVideo);

    expect(await validateCodexAudioFile(wavFile, ".wav")).toBe(wav.length);
    expect(await validateCodexAudioFile(mp3File, ".mp3")).toBe(mp3Id3.length);
    expect(await validateCodexAudioFile(m4aAudioFile, ".m4a")).toBeGreaterThan(0);
    expect(await validateCodexAudioFile(m4aVideoFile, ".m4a")).toBe(0);
    expect(await validateCodexAudioFile(oggFile, ".ogg")).toBe(oggGood.length);
    expect(await validateCodexAudioFile(webmAudioFile, ".webm")).toBe(webmAudio.length);
    expect(await validateCodexAudioFile(webmVideoFile, ".webm")).toBe(0);
  });
});

describe("Codex audio box sizes and decoded budget (adapted from T3 Code #60802, #61391, #60035, #60542)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-audio-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const hdlr = (handler: string) => {
    const body = Buffer.alloc(16);
    body.write(handler, 8, "latin1");
    return mp4Box("hdlr", body);
  };
  const track = (handler: string) => mp4Box("trak", mp4Box("mdia", hdlr(handler)));
  const ftyp = mp4Box("ftyp", Buffer.from("isom\0\0\0\0", "latin1"));
  // ISO BMFF size 0: the box runs to the end of the file.
  const box0 = (type: string, body: Buffer = Buffer.alloc(0)) => {
    const header = Buffer.alloc(8);
    header.write(type, 4, "latin1");
    return Buffer.concat([header, body]);
  };
  const box64 = (type: string, body: Buffer = Buffer.alloc(0), largeSize?: bigint) => {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(1, 0);
    header.write(type, 4, "latin1");
    header.writeBigUInt64BE(largeSize ?? BigInt(16 + body.length), 8);
    return Buffer.concat([header, body]);
  };
  const checkM4a = async (bytes: Buffer) => {
    const file = path.join(tmpDir, "sample.m4a");
    await fs.writeFile(file, bytes);
    return (await validateCodexAudioFile(file, ".m4a")) > 0;
  };

  it("accepts a trailing size-0 moov box and rejects size 0 elsewhere", async () => {
    const head = Buffer.concat([ftyp, mp4Box("mdat", Buffer.from("abc"))]);
    expect(await checkM4a(Buffer.concat([head, box0("moov", track("soun"))]))).toBe(true);
    expect(
      await checkM4a(Buffer.concat([head, box0("moov", Buffer.concat([track("soun"), track("vide")]))])),
    ).toBe(false);
    expect(await checkM4a(Buffer.concat([head, box0("moov", box0("trak", track("soun")))]))).toBe(
      false,
    );
    expect(
      await checkM4a(Buffer.concat([ftyp, box0("mdat", Buffer.from("abc")), mp4Box("moov", track("soun"))])),
    ).toBe(false);
  });

  it("follows 64-bit box sizes", async () => {
    const moov64 = box64("moov", box64("trak", box64("mdia", box64("hdlr", Buffer.from("\0".repeat(8) + "soun", "latin1")))));
    expect(await checkM4a(Buffer.concat([ftyp, box64("mdat", Buffer.from("abc")), mp4Box("moov", track("soun"))]))).toBe(true);
    expect(await checkM4a(Buffer.concat([ftyp, box64("mdat"), moov64]))).toBe(true);
    expect(
      await checkM4a(
        Buffer.concat([ftyp, box64("mdat", Buffer.from("abc")), mp4Box("moov", Buffer.concat([track("soun"), track("vide")]))]),
      ),
    ).toBe(false);
    expect(
      await checkM4a(Buffer.concat([ftyp, box64("mdat", Buffer.alloc(0), 0x100000010n), mp4Box("moov", track("soun"))])),
    ).toBe(false);
    expect(await checkM4a(Buffer.concat([ftyp, box64("mdat").subarray(0, 12)]))).toBe(false);
  });

  it("estimates decoded 24 kHz PCM16 bytes for WAV and MP3 audio", async () => {
    const wavFile = path.join(tmpDir, "clip.wav");
    const wav = makeValidWav(); // 16 data bytes at 32000 B/s -> 0.5 ms -> 12 samples
    await fs.writeFile(wavFile, wav);
    expect(await inspectCodexAudioFile(wavFile, ".wav")).toEqual({ size: wav.length, decoded: 24 });

    const mp3File = path.join(tmpDir, "clip.mp3");
    const frames = 100;
    const mp3 = Buffer.concat([makeValidMp3(true), ...Array.from({ length: frames - 1 }, () => makeValidMp3(false))]);
    await fs.writeFile(mp3File, mp3);
    const info = await inspectCodexAudioFile(mp3File, ".mp3");
    // 100 MPEG1 frames x 1152 samples / 44.1 kHz, resampled to 24 kHz PCM16.
    expect(info?.decoded).toBe(Math.ceil(((frames * 1152) / 44100) * 24_000 - 1e-3) * 2);
    expect(info?.size).toBe(mp3.length);

    // A file larger than the remaining encoded budget skips decoding.
    expect(await inspectCodexAudioFile(mp3File, ".mp3", 10)).toEqual({ size: mp3.length, decoded: mp3.length });
    expect(await inspectCodexAudioFile(path.join(tmpDir, "missing.mp3"), ".mp3")).toBeUndefined();
  });
});

describe("Multimodal attachment forwarding across drivers", () => {
  let tmpDir: string;
  let ledger: ProcessLedger;
  let codexDriver: CodexDriver | undefined;
  let claudeDriver: ClaudeDriver | undefined;
  let openCodeDriver: OpenCodeDriver | undefined;
  let antigravityDriver: AntigravityDriver | undefined;
  const servers: http.Server[] = [];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-driver-media-"));
    ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state") });
  });

  afterEach(async () => {
    await codexDriver?.shutdown();
    await claudeDriver?.shutdown();
    await openCodeDriver?.shutdown();
    await antigravityDriver?.shutdown();
    codexDriver = undefined;
    claudeDriver = undefined;
    openCodeDriver = undefined;
    antigravityDriver = undefined;
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("CodexDriver reports supportsAttachments=true, forwards image data URLs and audio-capable localAudio, and falls back for non-audio models or video containers", async () => {
    const capturedLog = path.join(tmpDir, "codex-inputs.jsonl");
    const mockCodex = path.join(tmpDir, "mock-codex.mjs");
    await fs.writeFile(
      mockCodex,
      `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let tSeq = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "codex/1.0" } });
  if (msg.method === "account/read") return send({ id: msg.id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
  if (msg.method === "model/list") {
    return send({
      id: msg.id,
      result: {
        data: [
          { model: "gpt-5-audio", displayName: "GPT-5 Audio", isDefault: true, inputModalities: ["text", "image", "audio"] },
          { model: "gpt-5-text-only", displayName: "GPT-5 Text", isDefault: false, inputModalities: ["text", "image"] },
        ],
        nextCursor: null,
      },
    });
  }
  if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "ct_" + (++tSeq) } } });
  if (msg.method === "turn/start") {
    fs.appendFileSync(${JSON.stringify(capturedLog)}, JSON.stringify(msg.params) + "\\n");
    const turnId = "turn_" + tSeq;
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: turnId } } });
    send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed" } } });
  }
});
`,
      "utf8",
    );

    const pngPath = path.join(tmpDir, "photo.bin");
    const wavPath = path.join(tmpDir, "voice.wav");
    const videoWebmPath = path.join(tmpDir, "video.webm");
    await fs.writeFile(pngPath, VALID_PNG);
    await fs.writeFile(wavPath, makeValidWav());
    await fs.writeFile(videoWebmPath, makeWebm([2, 1]));

    codexDriver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [mockCodex],
      codexHome: path.join(tmpDir, "codex-home"),
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    expect(codexDriver.capabilities.supportsAttachments).toBe(true);

    const events: RunnerEventPayload[] = [];
    codexDriver.setEventListener((ev) => events.push(ev));

    const snap = await codexDriver.probe();
    expect(snap.capabilities.supportsAttachments).toBe(true);

    // 1. Audio-capable model gets image data URL + valid localAudio, skipping video WebM.
    await codexDriver.startTurn({
      runId: "run_codex_audio",
      threadId: "th_1",
      model: "gpt-5-audio",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Analyze these files",
      attachments: [
        { id: "a1", name: "shot.png", mime_type: "image/jpeg", path: pngPath }, // deliberately mismatched MIME -> sniffed PNG
        { id: "a2", name: "voice.wav", mime_type: "audio/wav", path: wavPath },
        { id: "a3", name: "video.webm", mime_type: "video/webm", path: videoWebmPath },
      ],
    });
    await waitForEvent(events, (e) => e.run_id === "run_codex_audio" && e.kind === "run.completed");

    // 2. Non-audio model gets image data URL only (audio stays workspace path-only in prompt).
    await codexDriver.startTurn({
      runId: "run_codex_no_audio",
      threadId: "th_2",
      model: "gpt-5-text-only",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "No audio here",
      attachments: [
        { id: "a1", name: "shot.png", mime_type: "image/png", path: pngPath },
        { id: "a2", name: "voice.wav", mime_type: "audio/wav", path: wavPath },
      ],
    });
    await waitForEvent(events, (e) => e.run_id === "run_codex_no_audio" && e.kind === "run.completed");

    const calls = (await fs.readFile(capturedLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { input: Array<Record<string, unknown>> });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.input).toEqual([
      { type: "text", text: "Analyze these files" },
      { type: "image", url: `data:image/png;base64,${VALID_PNG.toString("base64")}` },
      { type: "localAudio", path: wavPath },
    ]);
    expect(calls[1]!.input).toEqual([
      { type: "text", text: "No audio here" },
      { type: "image", url: `data:image/png;base64,${VALID_PNG.toString("base64")}` },
    ]);
  });

  it("ClaudeDriver reports supportsAttachments=true, sends base64 image blocks with sniffed media_type, and falls back to string content for non-images", async () => {
    const pngPath = path.join(tmpDir, "chart.png");
    const bogusPngPath = path.join(tmpDir, "bogus.png");
    const wavPath = path.join(tmpDir, "clip.wav");
    await fs.writeFile(pngPath, VALID_PNG);
    await fs.writeFile(bogusPngPath, "not actually a png");
    await fs.writeFile(wavPath, makeValidWav());

    const capturedMessages: Array<unknown> = [];
    const queryFn = (invocation: ClaudeQueryInvocation): ClaudeQueryHandle => {
      const gen = (async function* () {
        if (typeof invocation.prompt !== "string") {
          for await (const msg of invocation.prompt) {
            capturedMessages.push(msg);
            break;
          }
        }
        yield {
          type: "system",
          subtype: "init",
          session_id: "claude_sess_1",
        };
        yield {
          type: "result",
          subtype: "success",
          session_id: "claude_sess_1",
          result: "done",
        };
      })();
      const handle = gen as unknown as ClaudeQueryHandle;
      (handle as unknown as Record<string, unknown>).interrupt = async () => undefined;
      (handle as unknown as Record<string, unknown>).close = () => {};
      return handle;
    };

    claudeDriver = new ClaudeDriver({
      binaryPath: "claude",
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      workspaceRoot: tmpDir,
      queryFn,
    });
    expect(claudeDriver.capabilities.supportsAttachments).toBe(true);

    const events: RunnerEventPayload[] = [];
    claudeDriver.setEventListener((ev) => events.push(ev));

    // 1. Valid PNG + bogus PNG + WAV -> only valid PNG becomes native image block, preceding text block.
    await claudeDriver.startTurn({
      runId: "run_claude_img",
      threadId: "th_c1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Inspect chart",
      attachments: [
        { id: "i1", name: "chart.png", mime_type: "image/jpeg", path: pngPath },
        { id: "i2", name: "bogus.png", mime_type: "image/png", path: bogusPngPath },
        { id: "i3", name: "clip.wav", mime_type: "audio/wav", path: wavPath },
      ],
    });
    await waitForEvent(events, (e) => e.run_id === "run_claude_img" && e.kind === "run.completed");

    // 2. Only WAV attachment -> plain string content preserved.
    await claudeDriver.startTurn({
      runId: "run_claude_fallback",
      threadId: "th_c2",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Check audio path",
      attachments: [{ id: "i3", name: "clip.wav", mime_type: "audio/wav", path: wavPath }],
    });
    await waitForEvent(events, (e) => e.run_id === "run_claude_fallback" && e.kind === "run.completed");

    expect(capturedMessages).toHaveLength(2);
    const firstMsg = capturedMessages[0] as { message: { content: unknown } };
    expect(firstMsg.message.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: VALID_PNG.toString("base64"),
        },
      },
      { type: "text", text: "Inspect chart" },
    ]);

    const secondMsg = capturedMessages[1] as { message: { content: unknown } };
    expect(secondMsg.message.content).toBe("Check audio path");
  });

  it("OpenCodeDriver reports supportsAttachments=true and forwards native file parts for images, text/plain, and PDF while skipping audio/corrupt images", async () => {
    const pngPath = path.join(tmpDir, "ui.png");
    const pdfPath = path.join(tmpDir, "spec.pdf");
    const wavPath = path.join(tmpDir, "voice.wav");
    const bogusPngPath = path.join(tmpDir, "bad.png");
    await fs.writeFile(pngPath, VALID_PNG);
    await fs.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
    await fs.writeFile(wavPath, makeValidWav());
    await fs.writeFile(bogusPngPath, "not-a-png");

    let capturedBody: { parts?: Array<Record<string, unknown>> } | undefined;
    let sseRes: http.ServerResponse | undefined;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/global/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ healthy: true, version: "1.19.6" }));
        return;
      }
      if (url.pathname === "/event" || url.pathname === "/global/event") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
        sseRes = res;
        return;
      }
      if (url.pathname === "/session" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "oc_sess_1" }));
        return;
      }
      if (url.pathname === "/session/oc_sess_1" && req.method === "PATCH") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "oc_sess_1",
            permission: [
              { permission: "*", pattern: "*", action: "allow" },
              { permission: "external_directory", pattern: "*", action: "allow" },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/session/oc_sess_1/prompt_async" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => {
          body += c;
        });
        req.on("end", () => {
          capturedBody = JSON.parse(body) as { parts?: Array<Record<string, unknown>> };
          res.writeHead(204);
          res.end();
          setTimeout(() => {
            sseRes?.write(
              `data: ${JSON.stringify({
                type: "session.status",
                properties: { sessionID: "oc_sess_1", status: { type: "busy" } },
              })}\n\n`,
            );
            sseRes?.write(
              `data: ${JSON.stringify({
                type: "session.idle",
                properties: { sessionID: "oc_sess_1" },
              })}\n\n`,
            );
          }, 20);
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const addr = server.address() as AddressInfo;

    openCodeDriver = new OpenCodeDriver({
      serverUrl: `http://127.0.0.1:${addr.port}`,
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    expect(openCodeDriver.capabilities.supportsAttachments).toBe(true);

    const events: RunnerEventPayload[] = [];
    openCodeDriver.setEventListener((ev) => events.push(ev));

    await openCodeDriver.startTurn({
      runId: "run_oc_attach",
      threadId: "th_oc1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Review image and spec",
      attachments: [
        { id: "o1", name: "ui.png", mime_type: "image/jpeg", path: pngPath },
        { id: "o2", name: "spec.pdf", mime_type: "application/pdf", path: pdfPath },
        { id: "o3", name: "voice.wav", mime_type: "audio/wav", path: wavPath },
        { id: "o4", name: "bad.png", mime_type: "image/png", path: bogusPngPath },
      ],
    });
    await waitForEvent(events, (e) => e.run_id === "run_oc_attach" && e.kind === "run.completed");

    expect(capturedBody?.parts).toEqual([
      { type: "text", text: "Review image and spec" },
      {
        type: "file",
        mime: "image/png",
        filename: "ui.png",
        url: pathToFileURL(pngPath).href,
      },
      {
        type: "file",
        mime: "application/pdf",
        filename: "spec.pdf",
        url: pathToFileURL(pdfPath).href,
      },
    ]);
  });

  it("AntigravityDriver reports supportsAttachments=true, forwards ACP image/audio/PDF blocks when advertised, and falls back when promptCapabilities are absent", async () => {
    const pngPath = path.join(tmpDir, "screen.png");
    const gifPath = path.join(tmpDir, "anim.gif");
    const wavPath = path.join(tmpDir, "voice.wav");
    const pdfPath = path.join(tmpDir, "brief.pdf");
    const wavBytes = makeValidWav();
    const pdfBytes = Buffer.from("%PDF-1.7\n%%EOF\n", "utf8");
    await fs.writeFile(pngPath, VALID_PNG);
    await fs.writeFile(gifPath, VALID_GIF);
    await fs.writeFile(wavPath, wavBytes);
    await fs.writeFile(pdfPath, pdfBytes);

    const makeFixtures = async (prefix: string, promptCapabilities: Record<string, boolean>) => {
      const initFile = path.join(tmpDir, `${prefix}-init.json`);
      const scriptFile = path.join(tmpDir, `${prefix}-script.jsonl`);
      const logFile = path.join(tmpDir, `${prefix}-log.jsonl`);
      await fs.writeFile(
        initFile,
        JSON.stringify([
          { dir: "out", msg: { jsonrpc: "2.0", id: 0, method: "initialize", params: {} } },
          {
            dir: "in",
            msg: {
              jsonrpc: "2.0",
              id: 0,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "agy", version: "1.6.0" },
                agentCapabilities: { promptCapabilities },
              },
            },
          },
        ]),
      );
      await fs.writeFile(
        scriptFile,
        [
          { dir: "out", msg: { jsonrpc: "2.0", id: 1, method: "session/new", params: {} } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 1, result: { sessionId: `sess_${prefix}` } } },
          { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/prompt", params: {} } },
          { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } } },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
      return { initFile, scriptFile, logFile };
    };

    // 1. Capabilities enabled: forwards image (PNG), audio (WAV), and PDF resource_link; skips GIF.
    const capOn = await makeFixtures("cap-on", {
      image: true,
      audio: true,
      embeddedContext: true,
    });
    antigravityDriver = new AntigravityDriver({
      binaryPath: fakeAgy,
      stateDir: path.join(tmpDir, "ag-state-on"),
      workspaceRoot: tmpDir,
      processLedger: ledger,
      baseEnv: {
        ...process.env,
        FAKE_AGY_INIT: capOn.initFile,
        FAKE_AGY_SCRIPT: capOn.scriptFile,
        FAKE_AGY_LOG: capOn.logFile,
      },
      extraAllowedEnv: ["FAKE_AGY_INIT", "FAKE_AGY_SCRIPT", "FAKE_AGY_LOG"],
    });
    expect(antigravityDriver.capabilities.supportsAttachments).toBe(true);

    const eventsOn: RunnerEventPayload[] = [];
    antigravityDriver.setEventListener((ev) => eventsOn.push(ev));

    await antigravityDriver.startTurn({
      runId: "run_ag_on",
      threadId: "th_ag1",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Inspect multimodal inputs",
      attachments: [
        { id: "g1", name: "screen.png", mime_type: "image/png", path: pngPath },
        { id: "g2", name: "anim.gif", mime_type: "image/gif", path: gifPath },
        { id: "g3", name: "voice.wav", mime_type: "audio/wav", path: wavPath },
        { id: "g4", name: "brief.pdf", mime_type: "application/pdf", path: pdfPath },
      ],
    });
    await waitForEvent(eventsOn, (e) => e.run_id === "run_ag_on" && e.kind === "run.completed");

    const sentOn = (await fs.readFile(capOn.logFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: { prompt?: unknown[] } })
      .find((m) => m.method === "session/prompt");

    expect(sentOn?.params?.prompt).toEqual([
      { type: "text", text: "Inspect multimodal inputs" },
      { type: "image", data: VALID_PNG.toString("base64"), mimeType: "image/png" },
      { type: "audio", data: wavBytes.toString("base64"), mimeType: "audio/wav" },
      {
        type: "resource_link",
        uri: pathToFileURL(pdfPath).href,
        name: "brief.pdf",
        mimeType: "application/pdf",
        size: pdfBytes.length,
      },
    ]);

    await antigravityDriver.shutdown();

    // 2. Capabilities disabled: falls back cleanly to text-only prompt block.
    const capOff = await makeFixtures("cap-off", {
      image: false,
      audio: false,
      embeddedContext: false,
    });
    antigravityDriver = new AntigravityDriver({
      binaryPath: fakeAgy,
      stateDir: path.join(tmpDir, "ag-state-off"),
      workspaceRoot: tmpDir,
      processLedger: ledger,
      baseEnv: {
        ...process.env,
        FAKE_AGY_INIT: capOff.initFile,
        FAKE_AGY_SCRIPT: capOff.scriptFile,
        FAKE_AGY_LOG: capOff.logFile,
      },
      extraAllowedEnv: ["FAKE_AGY_INIT", "FAKE_AGY_SCRIPT", "FAKE_AGY_LOG"],
    });
    const eventsOff: RunnerEventPayload[] = [];
    antigravityDriver.setEventListener((ev) => eventsOff.push(ev));

    await antigravityDriver.startTurn({
      runId: "run_ag_off",
      threadId: "th_ag2",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Path fallback only",
      attachments: [
        { id: "g1", name: "screen.png", mime_type: "image/png", path: pngPath },
        { id: "g3", name: "voice.wav", mime_type: "audio/wav", path: wavPath },
      ],
    });
    await waitForEvent(eventsOff, (e) => e.run_id === "run_ag_off" && e.kind === "run.completed");

    const sentOff = (await fs.readFile(capOff.logFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: { prompt?: unknown[] } })
      .find((m) => m.method === "session/prompt");

    expect(sentOff?.params?.prompt).toEqual([{ type: "text", text: "Path fallback only" }]);
  });
});
