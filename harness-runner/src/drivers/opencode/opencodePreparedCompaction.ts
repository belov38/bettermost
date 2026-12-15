// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.).
import * as crypto from "node:crypto";

// OpenCode 1.x's own constants: session/overflow.ts COMPACTION_BUFFER and
// provider/transform.ts OUTPUT_TOKEN_MAX (OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX overrides it).
export const OPENCODE_COMPACTION_BUFFER = 20_000;
export const OPENCODE_OUTPUT_TOKEN_MAX = 32_000;

// Metadata key stored on the compacted fork's synthetic tail message naming the source session.
export const OPENCODE_COMPACTED_FROM = "bettermostCompactedFrom";

export interface OpenCodeModelLimit {
  readonly context: number;
  readonly input?: number;
  readonly output?: number;
}

export interface OpenCodeCompactionConfig {
  readonly auto?: boolean;
  readonly reserved?: number;
}

export interface OpenCodeMessageInfo {
  readonly id: string;
  readonly sessionID?: string;
  readonly role: "user" | "assistant" | string;
  readonly parentID?: string;
  readonly summary?: boolean;
  readonly finish?: string;
  readonly error?: unknown;
  readonly agent?: string;
  readonly model?: { readonly providerID?: string; readonly modelID?: string };
  readonly time?: { readonly created?: number; readonly completed?: number };
  readonly tokens?: {
    readonly input?: number;
    readonly output?: number;
    readonly reasoning?: number;
    readonly cache?: { readonly read?: number; readonly write?: number };
  };
}

export interface OpenCodeMessagePart {
  readonly id?: string;
  readonly sessionID?: string;
  readonly messageID?: string;
  readonly type: string;
  readonly text?: string;
  readonly ignored?: boolean;
  readonly synthetic?: boolean;
  readonly auto?: boolean;
  readonly tail_start_id?: string;
  readonly filename?: string;
  readonly url?: string;
  readonly mime?: string;
  readonly agent?: string;
  readonly prompt?: string;
  readonly tool?: string;
  readonly state?: {
    readonly status?: string;
    readonly input?: unknown;
    readonly output?: string;
    readonly error?: string;
    readonly attachments?: ReadonlyArray<unknown>;
  };
  readonly metadata?: Record<string, unknown>;
}

export interface OpenCodeMessageWithParts {
  readonly info: OpenCodeMessageInfo;
  readonly parts: ReadonlyArray<OpenCodeMessagePart>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Computes OpenCode 1.x's native auto-compact threshold (matching session/overflow.ts),
 * or returns undefined when auto compaction is disabled or context limits are unknown.
 */
export function openCodeAutoCompactThreshold(input: {
  readonly limit?: OpenCodeModelLimit;
  readonly compaction?: OpenCodeCompactionConfig;
  readonly outputTokenMax?: number;
}): number | undefined {
  const { limit, compaction } = input;
  if (!limit || !Number.isFinite(limit.context) || limit.context <= 0 || compaction?.auto === false) {
    return undefined;
  }
  const outputCap =
    input.outputTokenMax && Number.isFinite(input.outputTokenMax) && input.outputTokenMax > 0
      ? input.outputTokenMax
      : OPENCODE_OUTPUT_TOKEN_MAX;
  const maxOutput =
    limit.output !== undefined && limit.output > 0 ? Math.min(limit.output, outputCap) : outputCap;
  const usable =
    limit.input && limit.input > 0
      ? limit.input - (compaction?.reserved ?? Math.min(OPENCODE_COMPACTION_BUFFER, maxOutput))
      : limit.context - maxOutput;
  return usable > 0 ? Math.floor(usable) : undefined;
}

export function parseOpenCodeMessagesWithParts(
  rawMessages: ReadonlyArray<Record<string, unknown>>,
): OpenCodeMessageWithParts[] | undefined {
  const out: OpenCodeMessageWithParts[] = [];
  for (const raw of rawMessages) {
    if (!isRecord(raw.info) || typeof raw.info.id !== "string" || typeof raw.info.role !== "string") {
      return undefined;
    }
    const rawParts = Array.isArray(raw.parts) ? raw.parts : [];
    const parts: OpenCodeMessagePart[] = [];
    for (const part of rawParts) {
      if (!isRecord(part) || typeof part.type !== "string") {
        return undefined;
      }
      parts.push(part as unknown as OpenCodeMessagePart);
    }
    out.push({
      info: raw.info as unknown as OpenCodeMessageInfo,
      parts,
    });
  }
  return out;
}

export function openCodeMessageComplete(message: OpenCodeMessageWithParts): boolean {
  return message.info.role === "user" || message.info.time?.completed !== undefined;
}

/** Deterministic JSON encoding for OpenCode snapshots and ownership comparisons. */
export function encodeOpenCodeMessages(value: unknown): string {
  return JSON.stringify(value);
}

/** SHA-256 hex snapshot of an OpenCode message list (OpenCode can edit messages in place). */
export function openCodeSnapshot(messages: ReadonlyArray<OpenCodeMessageWithParts>): string {
  return crypto.createHash("sha256").update(encodeOpenCodeMessages(messages)).digest("hex");
}

/**
 * A fork regenerates message and part IDs. Compare the content and relative message links
 * before treating a forked session as ours.
 */
export function openCodeForkContent(messages: ReadonlyArray<OpenCodeMessageWithParts>): string {
  const indices = new Map(messages.map(({ info }, index) => [info.id, index]));
  const link = (id: string | undefined) => (id !== undefined ? (indices.get(id) ?? id) : undefined);
  return encodeOpenCodeMessages(
    messages.map(({ info, parts }) => ({
      info: {
        ...info,
        id: undefined,
        sessionID: undefined,
        ...(info.role === "assistant" ? { parentID: link(info.parentID) } : {}),
      },
      parts: parts.map((part) => ({
        ...part,
        id: undefined,
        sessionID: undefined,
        messageID: undefined,
        ...(part.type === "compaction" && part.tail_start_id !== undefined
          ? { tail_start_id: link(part.tail_start_id) }
          : {}),
      })),
    })),
  );
}

/** The last assistant message with nothing incomplete before it: what a background compaction copies. */
export function openCodeCompactionCutIndex(
  messages: ReadonlyArray<OpenCodeMessageWithParts>,
): number {
  const firstIncomplete = messages.findIndex((message) => !openCodeMessageComplete(message));
  const end = firstIncomplete < 0 ? messages.length : firstIncomplete;
  for (let i = end - 1; i >= 0; i--) {
    if (messages[i]?.info.role === "assistant") {
      return i;
    }
  }
  return -1;
}

export function hasOpenCodeAttachment(message: OpenCodeMessageWithParts): boolean {
  return message.parts.some(
    (part) =>
      part.type === "file" ||
      (part.type === "tool" &&
        part.state?.status === "completed" &&
        Array.isArray(part.state.attachments) &&
        part.state.attachments.length > 0),
  );
}

export function isOpenCodeCompaction(message: OpenCodeMessageWithParts): boolean {
  return (
    (message.info.role === "assistant" && message.info.summary === true) ||
    message.parts.some((part) => part.type === "compaction")
  );
}

/** The copy's summary when it holds exactly the cut's messages, then one finished compaction. */
export function openCodeCopySummary(
  copy: ReadonlyArray<OpenCodeMessageWithParts>,
  cutIndex: number,
): OpenCodeMessageInfo | undefined {
  const request = copy[cutIndex + 1];
  const summary = copy[cutIndex + 2];
  return copy.length === cutIndex + 3 &&
    request?.parts.some((part) => part.type === "compaction") === true &&
    summary?.info.role === "assistant" &&
    summary.info.summary === true &&
    summary.info.finish !== undefined &&
    summary.info.error === undefined &&
    summary.info.time?.completed !== undefined &&
    summary.parts.some(
      (part) => part.type === "text" && !part.ignored && typeof part.text === "string" && part.text.trim().length > 0,
    )
    ? summary.info
    : undefined;
}

/**
 * The source's messages after the cut, turn by turn, as text for the compacted copy.
 * OpenCode 1.x has no API to copy messages between sessions, so the copy receives them
 * as one synthetic noReply user message.
 */
export function renderOpenCodeCompactionTail(
  messages: ReadonlyArray<OpenCodeMessageWithParts>,
): string {
  const blocks: string[] = [];
  for (const { info, parts } of messages) {
    const lines: string[] = [];
    const speaker = info.role === "user" ? "User" : "Assistant";
    for (const part of parts) {
      switch (part.type) {
        case "text":
          if (part.ignored !== true && typeof part.text === "string" && part.text.trim().length > 0) {
            lines.push(`${speaker}: ${part.text.trim()}`);
          }
          break;
        case "file": {
          const url = typeof part.url === "string" ? part.url : "";
          const label = part.filename ?? (url.startsWith("data:") ? "a file" : url || "a file");
          lines.push(`${speaker} attached ${label} (${part.mime ?? "application/octet-stream"})`);
          break;
        }
        case "subtask":
          lines.push(`User asked the ${part.agent ?? "sub"} agent: ${part.prompt ?? ""}`);
          break;
        case "tool": {
          const state = part.state;
          lines.push(
            `Assistant called ${part.tool ?? "tool"} with ${JSON.stringify(state?.input ?? {})}`,
          );
          if (state?.status === "completed") {
            lines.push(`${part.tool ?? "tool"} returned: ${state.output ?? ""}`);
          } else if (state?.status === "error") {
            lines.push(`${part.tool ?? "tool"} failed: ${state.error ?? ""}`);
          }
          break;
        }
        default:
          break;
      }
    }
    if (lines.length > 0) {
      blocks.push(lines.join("\n"));
    }
  }
  return blocks.join("\n\n");
}

// OpenCode's own estimate (util/token.ts): four characters per token.
export function openCodeTokenEstimate(text: string): number {
  return Math.round(text.length / 4);
}
