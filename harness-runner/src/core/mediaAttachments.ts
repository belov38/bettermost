// Shared multimodal attachment classification, magic-byte sniffing, and audio container
// validation adapted from pingdotgg/t3code (MIT License).

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { TurnAttachment } from "../protocol/types.js";

export const MAX_NATIVE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_NATIVE_AUDIO_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_CODEX_AUDIO_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_OPENCODE_FILE_PART_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_CLAUDE_MEDIA_PAYLOAD_BYTES = 24 * 1024 * 1024; // Headroom under Anthropic's 32 MB limit
export const MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MiB

export const STANDARD_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const ANTIGRAVITY_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/bmp",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export const CODEX_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".wav",
  ".mp3",
  ".m4a",
  ".ogg",
  ".webm",
]);

export const ANTIGRAVITY_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);

const GENERIC_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/unknown",
  "video/mp2t",
  "video/vnd.dlna.mpeg-tts",
]);

const IMAGE_MIME_BY_EXTENSION = new Map<string, string>([
  [".bmp", "image/bmp"],
  [".gif", "image/gif"],
  [".jfif", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

const AUDIO_MIME_BY_EXTENSION = new Map<string, string>([
  [".aac", "audio/aac"],
  [".flac", "audio/flac"],
  [".m4a", "audio/m4a"],
  [".mp3", "audio/mpeg"],
  [".ogg", "audio/ogg"],
  [".wav", "audio/wav"],
  [".webm", "audio/webm"],
]);

export function normalizeMimeType(mimeType: string | undefined): string {
  return mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function attachmentExtension(attachment: Pick<TurnAttachment, "name" | "path">): string {
  const source = attachment.name?.trim() || attachment.path?.trim() || "";
  return path.extname(source).toLowerCase();
}

export function resolveImageMimeType(
  attachment: Pick<TurnAttachment, "name" | "mime_type" | "path">,
  supportedMimes: ReadonlySet<string> = STANDARD_IMAGE_MIME_TYPES,
): string | null {
  const declared = normalizeMimeType(attachment.mime_type);
  if (supportedMimes.has(declared)) {
    return declared;
  }
  // Never override an explicit image/* type (e.g. image/svg+xml) or other definite MIME type.
  if (declared.startsWith("image/") || (declared !== "" && !GENERIC_MIME_TYPES.has(declared))) {
    return null;
  }
  const inferred = IMAGE_MIME_BY_EXTENSION.get(attachmentExtension(attachment));
  return inferred && supportedMimes.has(inferred) ? inferred : null;
}

export function resolveAudioMimeType(
  attachment: Pick<TurnAttachment, "name" | "mime_type" | "path">,
  supportedMimes: ReadonlySet<string> = ANTIGRAVITY_AUDIO_MIME_TYPES,
): string | null {
  const declared = normalizeMimeType(attachment.mime_type);
  if (supportedMimes.has(declared)) {
    return declared;
  }
  if (declared !== "" && !GENERIC_MIME_TYPES.has(declared)) {
    // Allow video/webm or video/mp4 only if extension is explicitly .webm/.m4a and container validator confirms audio-only.
    const ext = attachmentExtension(attachment);
    if (
      (declared === "video/webm" && ext === ".webm") ||
      (declared === "video/mp4" && ext === ".m4a")
    ) {
      const mapped = AUDIO_MIME_BY_EXTENSION.get(ext);
      return mapped && supportedMimes.has(mapped) ? mapped : null;
    }
    return null;
  }
  const inferred = AUDIO_MIME_BY_EXTENSION.get(attachmentExtension(attachment));
  return inferred && supportedMimes.has(inferred) ? inferred : null;
}

export type SniffedImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "image/bmp";

/**
 * Inspects file magic bytes to identify the actual raster image type.
 * Providers reject requests whose declared MIME type disagrees with the payload bytes.
 */
export function sniffImageMimeTypeFromBytes(bytes: Uint8Array): SniffedImageMimeType | null {
  const startsWith = (signature: readonly number[], offset = 0): boolean =>
    bytes.length >= offset + signature.length &&
    signature.every((byte, index) => bytes[offset + index] === byte);

  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  if (startsWith([0x42, 0x4d]) && bytes.length >= 14) return "image/bmp";
  return null;
}

/**
 * Reads a regular file up to `maxBytes` bytes. Returns `null` if the file does not exist,
 * is not a regular file, is empty, or exceeds `maxBytes`.
 */
export async function readBoundedFileBytes(
  filePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  if (maxBytes <= 0) {
    return null;
  }
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(filePath, "r");
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, maxBytes + 1));
    let totalRead = 0;
    while (totalRead < buf.length) {
      const { bytesRead } = await fh.read(buf, totalRead, buf.length - totalRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }
    if (totalRead === 0 || totalRead > maxBytes) {
      return null;
    }
    return buf.subarray(0, totalRead);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function readFilePrefix(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(filePath, "r");
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size === 0) {
      return null;
    }
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const { bytesRead } = await fh.read(buf, totalRead, toRead - totalRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }
    return totalRead > 0 ? buf.subarray(0, totalRead) : null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

// --- Audio container validation (adapted from t3code CodexAudio.ts / synthesisTimings.ts) ---

export function hasWavHeader(bytes: Buffer, size: number): boolean {
  if (
    size <= 44 ||
    bytes.length < 12 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE"
  ) {
    return false;
  }
  const length = bytes.readUInt32LE(4);
  return length === 0xffffffff || length + 8 <= size;
}

export function hasWavAudio(bytes: Buffer): boolean {
  if (!hasWavHeader(bytes, bytes.length)) {
    return false;
  }
  const riffSize = bytes.readUInt32LE(4);
  const end = riffSize === 0xffffffff ? bytes.length : riffSize + 8;
  let blockAlign = 0;
  for (let offset = 12; offset + 8 <= end; ) {
    const tag = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (tag === "data") {
      const length = size === 0xffffffff && riffSize === 0xffffffff ? end - offset : size;
      return blockAlign > 0 && length >= blockAlign && offset + length <= end;
    }
    if (offset + size > end) {
      return false;
    }
    if (tag === "fmt ") {
      if (size < 16 || !bytes.readUInt16LE(offset + 2) || !bytes.readUInt32LE(offset + 4)) {
        return false;
      }
      blockAlign = bytes.readUInt16LE(offset + 12);
    }
    offset += size + (size & 1);
  }
  return false;
}

const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG1_RATES = [44100, 48000, 32000];

function mp3FrameHeaderAt(bytes: Uint8Array, at: number) {
  const sync = bytes[at];
  const flags = bytes[at + 1];
  const info = bytes[at + 2];
  if (sync !== 0xff || flags === undefined || info === undefined || (flags & 0xe0) !== 0xe0) {
    return undefined;
  }
  const version = (flags >> 3) & 3;
  if (version === 1 || ((flags >> 1) & 3) !== 1) {
    return undefined;
  }
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[info >> 4];
  const base = MPEG1_RATES[(info >> 2) & 3];
  if (!kbps || base === undefined) {
    return undefined;
  }
  const rate = mpeg1 ? base : version === 2 ? base / 2 : base / 4;
  const samples = mpeg1 ? 1152 : 576;
  return {
    length: Math.floor(((samples / 8) * kbps * 1000) / rate) + ((info >> 1) & 1),
    seconds: samples / rate,
  };
}

export function mp3FrameAt(
  bytes: Uint8Array,
  seconds: number,
): { readonly offset: number; readonly seconds: number } | undefined {
  let at =
    bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10
      ? 10 + ((bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!)
      : 0;
  let elapsed = 0;
  while (at + 4 <= bytes.length) {
    const frame = mp3FrameHeaderAt(bytes, at);
    if (!frame) {
      at++;
      continue;
    }
    if (at + frame.length > bytes.length) {
      return undefined;
    }
    if (elapsed + frame.seconds > seconds) {
      return { offset: at, seconds: elapsed };
    }
    elapsed += frame.seconds;
    at += frame.length;
  }
  return undefined;
}

export function isOggAudio(bytes: Buffer): boolean {
  if (bytes.length < 28 || bytes.toString("latin1", 0, 6) !== "OggS\x00\x02") {
    return false;
  }
  const packet = 27 + bytes[26]!;
  if (packet === 27 || bytes[27]! < 8 || packet + 8 > bytes.length) {
    return false;
  }
  let end = packet;
  for (let i = 27; i < packet; i++) {
    end += bytes[i]!;
  }
  // Reject multiplexed streams where a second beginning-of-stream page could introduce video.
  if (
    end + 27 > bytes.length ||
    bytes.toString("latin1", end, end + 4) !== "OggS" ||
    (bytes[end + 5]! & 2) !== 0
  ) {
    return false;
  }
  const signature = bytes.toString("latin1", packet, packet + 8);
  return (
    signature === "OpusHead" ||
    signature.startsWith("\x01vorbis") ||
    signature.startsWith("\x7fFLAC") ||
    signature === "Speex   "
  );
}

async function readAt(fh: fs.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  return buf.subarray(0, bytesRead);
}

async function isAudioMp4(fh: fs.FileHandle, size: number): Promise<boolean> {
  let at = 0;
  let audio = false;
  let movieEnd: number | undefined;
  let windowStart = 0;
  let chunk: Buffer = Buffer.alloc(0);
  for (let boxes = 0; at < (movieEnd ?? size) && boxes < 48; boxes++) {
    if (at + 28 > windowStart + chunk.length) {
      chunk = await readAt(fh, at, 4096);
      if (chunk.length < 8) {
        return false;
      }
      windowStart = at;
    }
    const bytes = chunk.subarray(at - windowStart);
    if (bytes.length < 8) {
      return false;
    }
    const size32 = bytes.readUInt32BE(0);
    const type = bytes.toString("latin1", 4, 8);
    // size32 === 1 means a 64-bit length follows the type (large phone recordings).
    const headerLength = size32 === 1 ? 16 : 8;
    const end = movieEnd ?? size;
    if (headerLength === 16 && bytes.length < 16) {
      return false;
    }
    // ISO BMFF size 0 means a top-level box extends to the end of the file.
    const bigLength =
      headerLength === 16
        ? bytes.readBigUInt64BE(8)
        : BigInt(size32 === 0 && movieEnd === undefined ? end - at : size32);
    if (bigLength < BigInt(headerLength) || bigLength > BigInt(end - at)) {
      return false;
    }
    const length = Number(bigLength);
    if (at === 0 && type !== "ftyp") {
      return false;
    }
    if (type === "moov") {
      if (movieEnd !== undefined) {
        return false;
      }
      movieEnd = at + length;
    }
    if (movieEnd !== undefined && type === "hdlr") {
      if (length < headerLength + 12 || bytes.length < headerLength + 12) {
        return false;
      }
      const handler = bytes.toString("latin1", headerLength + 8, headerLength + 12);
      if (handler === "vide") {
        return false;
      }
      if (handler === "soun") {
        audio = true;
      }
    }
    at += type === "moov" || type === "trak" || type === "mdia" ? headerLength : length;
  }
  return at === movieEnd && audio;
}

function webmElement(bytes: Buffer, at: number) {
  const first = bytes[at];
  if (first === undefined || first === 0) {
    return undefined;
  }
  const idLength = Math.clz32(first) - 23;
  const sizeAt = at + idLength;
  const sizeByte = bytes[sizeAt];
  if (sizeByte === undefined || sizeByte === 0) {
    return undefined;
  }
  const sizeLength = Math.clz32(sizeByte) - 23;
  const start = sizeAt + sizeLength;
  if (idLength > 4 || sizeLength > 8 || start > bytes.length) {
    return undefined;
  }
  let size = sizeByte & (0xff >> sizeLength);
  for (let i = sizeAt + 1; i < start; i++) {
    size = size * 256 + bytes[i]!;
  }
  const end = size === 2 ** (7 * sizeLength) - 1 ? Infinity : start + size;
  return { id: bytes.readUIntBE(at, idLength), start, end };
}

export function isAudioWebm(bytes: Buffer): boolean {
  const header = webmElement(bytes, 0);
  if (header?.id !== 0x1a45dfa3 || !bytes.subarray(header.start, header.end).includes("webm")) {
    return false;
  }
  const segment = webmElement(bytes, header.end);
  if (segment?.id !== 0x18538067) {
    return false;
  }
  let at = segment.start;
  while (at < segment.end) {
    const element = webmElement(bytes, at);
    if (!element || element.end > bytes.length || element.end > segment.end) {
      return false;
    }
    at = element.end;
    if (element.id !== 0x1654ae6b) {
      continue;
    }
    let audio = false;
    for (let pos = element.start; pos < element.end; ) {
      const field = webmElement(bytes, pos);
      if (!field || field.end > element.end) {
        return false;
      }
      pos = field.id === 0xae ? field.start : field.end;
      if (field.id === 0x83) {
        const width = field.end - field.start;
        if (width < 1 || width > 4 || bytes.readUIntBE(field.start, width) !== 2) {
          return false;
        }
        audio = true;
      }
    }
    return audio;
  }
  return false;
}

// Codex budgets a turn's audio as 24 kHz PCM16 after decoding, not as bytes on disk.
export const CODEX_DECODED_AUDIO_BUDGET_BYTES = 64 * 1024 * 1024;
// Codex caps each audio data URL at 50 MiB, `data:audio/wav;base64,` prefix included. Base64 comes
// in 4-character blocks, so reserving 24 gives the exact boundary for any 21-24 character prefix.
export const CODEX_AUDIO_FILE_BUDGET_BYTES = ((MAX_CODEX_AUDIO_TOTAL_BYTES - 24) / 4) * 3;
const MP3_CHUNK_BYTES = 64 * 1024;

function mp3AudioStart(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
    return 0;
  }
  // ID3 artwork can be much larger than the first audio frame.
  const tagSize = (bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!;
  const footerSize = bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0;
  return 10 + tagSize + footerSize;
}

/** Counts the playing time of an MP3 stream from its frame headers as chunks arrive. */
function mp3Duration() {
  let carry = new Uint8Array(0);
  let seconds = 0;
  return {
    push(chunk: Uint8Array) {
      const bytes = new Uint8Array(carry.length + chunk.length);
      bytes.set(carry);
      bytes.set(chunk, carry.length);
      let at = 0;
      while (at + 4 <= bytes.length) {
        const frame = mp3FrameHeaderAt(bytes, at);
        if (!frame) {
          at++;
          continue;
        }
        if (at + frame.length > bytes.length) {
          break;
        }
        seconds += frame.seconds;
        at += frame.length;
      }
      carry = bytes.slice(at);
    },
    get seconds() {
      return seconds;
    },
  };
}

function decodedPcm16Bytes(seconds: number): number {
  // A tiny epsilon keeps float rounding across thousands of frames from adding a sample.
  return Math.ceil(seconds * 24_000 - 1e-3) * 2;
}

async function mp3DecodedAudioBytes(fh: fs.FileHandle, size: number): Promise<number> {
  const duration = mp3Duration();
  for (let at = 0; at < size; ) {
    const chunk = await readAt(fh, at, Math.min(MP3_CHUNK_BYTES, size - at));
    if (chunk.length === 0) {
      break;
    }
    if (at === 0) {
      const start = mp3AudioStart(chunk);
      if (start >= size) {
        return size;
      }
      if (start >= chunk.length) {
        at = start;
        continue;
      }
      duration.push(chunk.subarray(start));
    } else {
      duration.push(chunk);
    }
    at += chunk.length;
    if (duration.seconds > 0) {
      const decoded = decodedPcm16Bytes(duration.seconds);
      if (decoded > CODEX_DECODED_AUDIO_BUDGET_BYTES) {
        return decoded;
      }
    }
  }
  return duration.seconds > 0 ? decodedPcm16Bytes(duration.seconds) : size;
}

/**
 * Estimates a WAV or MP3's decoded 24 kHz PCM16 size. Other formats count their size on disk,
 * which underestimates compressed audio.
 */
async function codexDecodedAudioBytes(
  fh: fs.FileHandle,
  ext: string,
  size: number,
): Promise<number> {
  if (ext === ".mp3") {
    return mp3DecodedAudioBytes(fh, size);
  }
  if (ext !== ".wav") {
    return size;
  }
  let byteRate = 0;
  for (let at = 12, chunks = 0; at + 8 <= size && chunks < 64; chunks++) {
    const bytes = await readAt(fh, at, 24);
    if (bytes.length < 8) {
      return size;
    }
    const id = bytes.toString("latin1", 0, 4);
    const length = bytes.readUInt32LE(4);
    if (id === "fmt " && bytes.length >= 20) {
      byteRate = bytes.readUInt32LE(16);
    }
    if (id === "data") {
      if (byteRate === 0) {
        return size;
      }
      // Streaming encoders can leave the data length unknown.
      const data = length === 0 || at + 8 + length > size ? size - at - 8 : length;
      return Math.ceil((data * 24_000) / byteRate) * 2;
    }
    // RIFF pads odd-sized chunks to an even length.
    at += 8 + length + (length % 2);
  }
  return size;
}

async function isCodexAudio(fh: fs.FileHandle, ext: string, size: number): Promise<boolean> {
  if (ext === ".m4a") {
    return isAudioMp4(fh, size);
  }
  const header = await readAt(fh, 0, ext === ".webm" ? 64 * 1024 : 2048);
  if (header.length < 12) {
    return false;
  }
  switch (ext) {
    case ".wav":
      return hasWavHeader(header, size);
    case ".mp3": {
      const start = mp3AudioStart(header);
      if (start === 0) {
        return mp3FrameAt(header, 0)?.offset === 0;
      }
      if (start >= size) {
        return false;
      }
      const frame = await readAt(fh, start, 2048);
      return mp3FrameAt(frame, 0)?.offset === 0;
    }
    case ".ogg":
      return isOggAudio(header);
    case ".webm":
      return isAudioWebm(header);
    default:
      return false;
  }
}

export interface CodexAudioFileInfo {
  /** Size on disk. */
  readonly size: number;
  /** Estimated decoded 24 kHz PCM16 size Codex charges against its per-turn audio budget. */
  readonly decoded: number;
}

/**
 * Validates that `filePath` holds audio-only media matching `extension` (`.wav`, `.mp3`, `.m4a`,
 * `.ogg`, `.webm`) and estimates its decoded size. Skips decoding when the file alone exceeds
 * `remainingEncodedBytes`, since it will not be sent natively anyway.
 */
export async function inspectCodexAudioFile(
  filePath: string,
  extension: string,
  remainingEncodedBytes = MAX_CODEX_AUDIO_TOTAL_BYTES,
): Promise<CodexAudioFileInfo | undefined> {
  const ext = extension.toLowerCase();
  if (!CODEX_AUDIO_EXTENSIONS.has(ext)) {
    return undefined;
  }
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(filePath, "r");
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size <= 0) {
      return undefined;
    }
    const size = stat.size;
    if (!(await isCodexAudio(fh, ext, size))) {
      return undefined;
    }
    const decoded =
      size > remainingEncodedBytes ? size : await codexDecodedAudioBytes(fh, ext, size);
    return { size, decoded };
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Validates that `filePath` contains valid audio-only media matching `extension`
 * (`.wav`, `.mp3`, `.m4a`, `.ogg`, `.webm`). Returns the file byte size if valid, else `0`.
 */
export async function validateCodexAudioFile(
  filePath: string,
  extension: string,
): Promise<number> {
  const ext = extension.toLowerCase();
  if (!CODEX_AUDIO_EXTENSIONS.has(ext)) {
    return 0;
  }
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(filePath, "r");
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size <= 0) {
      return 0;
    }
    return (await isCodexAudio(fh, ext, stat.size)) ? stat.size : 0;
  } catch {
    return 0;
  } finally {
    await fh?.close().catch(() => {});
  }
}
