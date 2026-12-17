// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import type {
  PlanEntryStatus,
  SessionNotification,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk";

import { getKnownSecrets, redactObject, redactSecrets } from "../../core/redact.js";
import type {
  AgentTurnItemKind,
  AgentTurnItemStatus,
  RunnerEventPayload,
} from "../../protocol/types.js";

export interface TrackedAcpToolCall {
  toolCallId: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  name?: string;
  meta?: Record<string, unknown>;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ReadonlyArray<ToolCallContent>;
  locations?: ReadonlyArray<ToolCallLocation>;
}

export interface ActiveReasoningState {
  itemId?: string;
  text: string;
}

export interface StreamRedactorState {
  buffer: string;
  itemId?: string;
  /**
   * When an active regex-matched credential exceeds MAX_STREAM_BUFFER_CHARS,
   * we mask it immediately and suppress its remaining token-body characters
   * across subsequent chunks until a delimiter arrives.
   */
  suppressPattern?: RegExp;
}

export interface AcpEventMapperContext {
  readonly threadId: string;
  readonly runId: string;
  readonly nativeThreadId: string;
  readonly nativeTurnId?: string;
  readonly toolCalls: Map<string, TrackedAcpToolCall>;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly normalizeToolCall?: (tracked: TrackedAcpToolCall) => TrackedAcpToolCall;
  activeReasoning?: ActiveReasoningState;
  textStream?: StreamRedactorState;
  reasoningStream?: StreamRedactorState;
}

export interface McpToolCallIdentity {
  readonly server: string;
  readonly tool: string;
}

const PATTERN_PREFIXES: ReadonlyArray<string> = [
  "AIza",
  "ya29.",
  "1//",
  "4/0",
  "sk-",
  "ghp_",
  "gho_",
  "github_pat_",
  "bmrt_",
  "bmlm_",
  "bmr_",
  "Bearer ",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "BETTERMOST_RUNNER_TOKEN",
  "API_KEY",
  "ACCESS_TOKEN",
  "AUTH_TOKEN",
  "SECRET_KEY",
  "?code=",
  "&code=",
];

interface ActiveSecretTailSpec {
  readonly re: RegExp;
  readonly contRe: RegExp;
}

// Each spec mirrors SECRET_PATTERNS boundary rules so non-secret strings (e.g. "x4/0...")
// do not trigger bogus holdbacks, and provides the continuation char class for fail-closed overflow.
const ACTIVE_SECRET_TAIL_SPECS: ReadonlyArray<ActiveSecretTailSpec> = [
  { re: /\bAIza[0-9A-Za-z_-]*$/u, contRe: /^[0-9A-Za-z_-]+/u },
  { re: /(?<![A-Za-z0-9_-])ya29\.[0-9A-Za-z._-]*$/u, contRe: /^[0-9A-Za-z._-]+/u },
  { re: /(?<![A-Za-z0-9_/-])1\/\/[0-9A-Za-z._-]*$/u, contRe: /^[0-9A-Za-z._-]+/u },
  { re: /(?<![A-Za-z0-9_/-])4\/0[0-9A-Za-z._~-]*$/u, contRe: /^[0-9A-Za-z._~-]+/u },
  { re: /\bsk-[A-Za-z0-9_-]*$/u, contRe: /^[A-Za-z0-9_-]+/u },
  { re: /\bgh[po]_[A-Za-z0-9]*$/u, contRe: /^[A-Za-z0-9]+/u },
  { re: /\bgithub_pat_[A-Za-z0-9_]*$/u, contRe: /^[A-Za-z0-9_]+/u },
  { re: /\bbmr[t]?_[A-Za-z0-9._-]*$/u, contRe: /^[A-Za-z0-9._-]+/u },
  { re: /\bbmlm_[A-Za-z0-9._-]*$/u, contRe: /^[A-Za-z0-9._-]+/u },
  { re: /\bBearer(?:\s+[^\s"',;]*)?$/iu, contRe: /^[^\s"',;]+/u },
  {
    re: /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|BETTERMOST_RUNNER_TOKEN|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY)(?:\s*(?:[=:]\s*[^\s"',;]*)?)?$/iu,
    contRe: /^[^\s"',;]+/u,
  },
  { re: /[?&]code=[^&\s"'#]*$/iu, contRe: /^[^&\s"'#]+/u },
];

const MAX_STREAM_BUFFER_CHARS = 16_384;

function collectActiveKnownSecrets(knownSecrets?: ReadonlyArray<string>): string[] {
  const unique = new Set<string>();
  for (const secret of getKnownSecrets()) {
    if (secret.length >= 4) unique.add(secret);
  }
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (secret.length >= 4) unique.add(secret);
    }
  }
  return [...unique];
}

function matchLongestActiveSecretTail(
  text: string,
): { readonly length: number; readonly spec: ActiveSecretTailSpec } | undefined {
  let best: { readonly length: number; readonly spec: ActiveSecretTailSpec } | undefined;
  for (const spec of ACTIVE_SECRET_TAIL_SPECS) {
    const match = spec.re.exec(text);
    if (match && (!best || match[0].length > best.length)) {
      best = { length: match[0].length, spec };
    }
  }
  return best;
}

function computePrefixAndKnownTailHoldback(
  text: string,
  allSecrets: ReadonlyArray<string>,
): number {
  let hold = 0;

  // Hold back any trailing proper prefix of a pattern marker (case-insensitive for Bearer/env/code markers).
  const lower = text.toLowerCase();
  for (const prefix of PATTERN_PREFIXES) {
    const lowerPrefix = prefix.toLowerCase();
    const maxLen = Math.min(text.length, prefix.length - 1);
    for (let len = maxLen; len > hold; len--) {
      if (lower.endsWith(lowerPrefix.slice(0, len))) {
        hold = len;
        break;
      }
    }
  }

  // Hold back any trailing proper prefix of a known dynamic secret (local or globally registered).
  for (const secret of allSecrets) {
    const maxLen = Math.min(text.length, secret.length - 1);
    for (let len = maxLen; len > hold; len--) {
      if (text.endsWith(secret.slice(0, len))) {
        hold = len;
        break;
      }
    }
  }

  return hold;
}

function adjustEmitBoundaryForKnownSecrets(
  text: string,
  initialEmitLen: number,
  allSecrets: ReadonlyArray<string>,
): number {
  let emitLen = initialEmitLen;
  let changed = true;
  while (changed && emitLen > 0 && text.length - emitLen <= MAX_STREAM_BUFFER_CHARS) {
    changed = false;
    for (const secret of allSecrets) {
      const searchStart = Math.max(0, emitLen - secret.length + 1);
      const boundaryText = text.slice(searchStart, emitLen + secret.length - 1);
      let rel = boundaryText.indexOf(secret);
      while (rel !== -1 && searchStart + rel < emitLen) {
        const idx = searchStart + rel;
        if (idx + secret.length > emitLen) {
          emitLen = idx;
          changed = true;
          break;
        }
        rel = boundaryText.indexOf(secret, rel + 1);
      }
      if (changed) break;
    }
  }
  return emitLen;
}

function pushStreamChunk(
  state: StreamRedactorState,
  chunk: string,
  knownSecrets?: ReadonlyArray<string>,
): string {
  let input = chunk;
  if (state.suppressPattern) {
    const cont = state.suppressPattern.exec(input);
    if (cont) {
      input = input.slice(cont[0].length);
    }
    if (input.length === 0) {
      return "";
    }
    state.suppressPattern = undefined;
  }

  const combined = state.buffer + input;
  const allSecrets = collectActiveKnownSecrets(knownSecrets);
  const activeTail = matchLongestActiveSecretTail(combined);
  const prefixAndKnownHold = computePrefixAndKnownTailHoldback(combined, allSecrets);
  const hold = Math.max(activeTail?.length ?? 0, prefixAndKnownHold);

  if (hold === 0) {
    state.buffer = "";
    return redactSecrets(combined, knownSecrets);
  }

  // Case 1: Active regex-matched credential itself exceeded the buffer cap -> fail closed.
  if (activeTail && activeTail.length > MAX_STREAM_BUFFER_CHARS) {
    const matchStart = combined.length - activeTail.length;
    const prefixRaw = combined.slice(0, matchStart);
    const prefixTailHold = computePrefixAndKnownTailHoldback(prefixRaw, allSecrets);
    const safePrefixEnd = Math.max(0, matchStart - prefixTailHold);
    state.buffer = "";
    state.suppressPattern = activeTail.spec.contRe;
    const safePrefix = safePrefixEnd > 0 ? redactSecrets(combined.slice(0, safePrefixEnd), knownSecrets) : "";
    return `${safePrefix}[REDACTED]`;
  }

  const emitLen = adjustEmitBoundaryForKnownSecrets(combined, combined.length - hold, allSecrets);
  if (combined.length - emitLen <= MAX_STREAM_BUFFER_CHARS) {
    state.buffer = combined.slice(emitLen);
    if (emitLen === 0) {
      return "";
    }
    return redactSecrets(combined.slice(0, emitLen), knownSecrets);
  }

  // Case 2: Boundary adjustment overflowed MAX_STREAM_BUFFER_CHARS (e.g. overlapping repeated secrets).
  // Mask the unresolved overflow span fail-closed while preserving the bounded trailing candidate.
  if (hold > MAX_STREAM_BUFFER_CHARS) {
    state.buffer = "";
    return "[REDACTED]";
  }
  const safeTailStart = combined.length - hold;
  const prefixRaw = combined.slice(0, emitLen);
  const prefixTailHold = computePrefixAndKnownTailHoldback(prefixRaw, allSecrets);
  const safePrefixEnd = Math.max(0, emitLen - prefixTailHold);
  const safePrefix = safePrefixEnd > 0 ? redactSecrets(combined.slice(0, safePrefixEnd), knownSecrets) : "";
  state.buffer = combined.slice(safeTailStart);
  return `${safePrefix}[REDACTED]`;
}

function drainStreamBuffer(
  state: StreamRedactorState | undefined,
  knownSecrets?: ReadonlyArray<string>,
): string {
  if (!state) {
    return "";
  }
  state.suppressPattern = undefined;
  if (state.buffer.length === 0) {
    return "";
  }
  const flushed = redactSecrets(state.buffer, knownSecrets);
  state.buffer = "";
  return flushed;
}

export function flushTextStream(ctx: AcpEventMapperContext): RunnerEventPayload | undefined {
  const state = ctx.textStream;
  const flushed = drainStreamBuffer(state, ctx.knownSecrets);
  const itemId = state?.itemId;
  ctx.textStream = undefined;
  if (!flushed) {
    return undefined;
  }
  return {
    kind: "text.delta",
    thread_id: ctx.threadId,
    run_id: ctx.runId,
    native_thread_id: ctx.nativeThreadId,
    ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
    data: {
      delta: flushed,
      ...(itemId ? { native_item_id: itemId } : {}),
    },
  };
}

export function flushActiveReasoning(ctx: AcpEventMapperContext): RunnerEventPayload[] {
  const events: RunnerEventPayload[] = [];
  const flushed = drainStreamBuffer(ctx.reasoningStream, ctx.knownSecrets);
  const streamItemId = ctx.reasoningStream?.itemId;
  ctx.reasoningStream = undefined;
  if (flushed) {
    if (!ctx.activeReasoning) {
      ctx.activeReasoning = {
        ...(streamItemId ? { itemId: streamItemId } : {}),
        text: flushed,
      };
    } else {
      ctx.activeReasoning.text += flushed;
      if (!ctx.activeReasoning.itemId && streamItemId) {
        ctx.activeReasoning.itemId = streamItemId;
      }
    }
    events.push({
      kind: "reasoning.delta",
      thread_id: ctx.threadId,
      run_id: ctx.runId,
      native_thread_id: ctx.nativeThreadId,
      ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
      data: {
        delta: flushed,
        ...(ctx.activeReasoning.itemId ? { native_item_id: ctx.activeReasoning.itemId } : {}),
      },
    });
  }

  const active = ctx.activeReasoning;
  if (!active) {
    return events;
  }
  ctx.activeReasoning = undefined;
  events.push({
    kind: "reasoning.done",
    thread_id: ctx.threadId,
    run_id: ctx.runId,
    native_thread_id: ctx.nativeThreadId,
    ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
    data: {
      ...(active.itemId ? { native_item_id: active.itemId } : {}),
      summary: redactSecrets(active.text, ctx.knownSecrets),
    },
  });
  return events;
}

export function flushAllPendingStreams(ctx: AcpEventMapperContext): RunnerEventPayload[] {
  const events: RunnerEventPayload[] = [];
  const textEv = flushTextStream(ctx);
  if (textEv) events.push(textEv);
  events.push(...flushActiveReasoning(ctx));
  return events;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function mapToolCallStatus(status: ToolCallStatus | null | undefined): AgentTurnItemStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

function mapPlanEntryStatus(status: PlanEntryStatus): AgentTurnItemStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
  }
}

function extractTextFromContent(content: ReadonlyArray<ToolCallContent> | undefined): string | undefined {
  if (!content || content.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "content" && item.content.type === "text" && item.content.text.length > 0) {
      parts.push(item.content.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Recognizes MCP tool calls by ACP tool call `name`, `_meta`, or `title`
 * (adapted from T3 Code commit bcafd50746 / runtimeModel.ts).
 */
export function extractMcpToolCallIdentity(
  tracked: Pick<TrackedAcpToolCall, "name" | "title" | "meta">,
): McpToolCallIdentity | undefined {
  const meta = tracked.meta;
  // Explicit nested _meta.<vendor>.toolCall.mcp = { server, tool }
  if (meta) {
    for (const val of Object.values(meta)) {
      if (!isRecord(val)) continue;
      const tc = isRecord(val.toolCall) ? val.toolCall : undefined;
      const mcp = tc && isRecord(tc.mcp) ? tc.mcp : isRecord(val.mcp) ? val.mcp : undefined;
      if (mcp) {
        const server = asString(mcp.server)?.trim();
        const tool = asString(mcp.tool)?.trim();
        if (server && tool) {
          return { server, tool };
        }
      }
    }
    const directServer = asString(meta.serverName)?.trim() ?? asString(meta.mcpServer)?.trim();
    const directTool = asString(meta.toolName)?.trim() ?? asString(meta.mcpTool)?.trim();
    if (directServer && directTool) {
      const stripped = directTool.startsWith(`mcp__${directServer}__`)
        ? directTool.slice(`mcp__${directServer}__`.length)
        : directTool;
      if (stripped) {
        return { server: directServer, tool: stripped };
      }
    }
  }

  const claudeCode = meta && isRecord(meta.claudeCode) ? meta.claudeCode : undefined;
  const gooseToolCall =
    meta && isRecord(meta.goose) && isRecord(meta.goose.toolCall) ? meta.goose.toolCall : undefined;

  const candidates = [
    tracked.name,
    asString(meta?.toolName),
    asString(claudeCode?.toolName),
    asString(gooseToolCall?.toolName),
    tracked.title,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);

  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    // Standard ACP / Claude / Codex / Copilot MCP naming: mcp__<server>__<tool> or mcp::<server>::<tool>
    const doubleDelim = /^mcp(?:__|::)([^_:][^:]*?)(?:__|::)(.+)$/i.exec(trimmed);
    if (doubleDelim?.[1] && doubleDelim[2]) {
      return { server: doubleDelim[1], tool: doubleDelim[2] };
    }
    // Single-underscore naming used by some ACP servers (e.g. mcp_bettermost_search_posts)
    const singleDelim = /^mcp_([a-z0-9-]+)_([a-z0-9_.-]+)$/i.exec(trimmed);
    if (singleDelim?.[1] && singleDelim[2]) {
      return { server: singleDelim[1], tool: singleDelim[2] };
    }
  }
  return undefined;
}

export function extractCommandFromInput(rawInput: unknown): {
  readonly command?: string;
  readonly cwd?: string;
} {
  if (typeof rawInput === "string" && rawInput.trim().length > 0) {
    return { command: rawInput };
  }
  if (!isRecord(rawInput)) {
    return {};
  }
  const command =
    asString(rawInput.CommandLine) ??
    asString(rawInput.commandLine) ??
    asString(rawInput.command) ??
    asString(rawInput.cmd);
  const cwd = asString(rawInput.Cwd) ?? asString(rawInput.cwd);
  return {
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function extractCommandOutput(
  rawOutput: unknown,
  content: ReadonlyArray<ToolCallContent> | undefined,
  knownSecrets?: ReadonlyArray<string>,
): { readonly output?: string; readonly exitCode?: number } {
  let output: string | undefined;
  let exitCode: number | undefined;
  if (isRecord(rawOutput)) {
    if (typeof rawOutput.combinedOutput === "string") output = rawOutput.combinedOutput;
    else if (typeof rawOutput.output === "string") output = rawOutput.output;
    else if (typeof rawOutput.stdout === "string") output = rawOutput.stdout;

    if (typeof rawOutput.exitCode === "number") exitCode = rawOutput.exitCode;
    else if (typeof rawOutput.exit_code === "number") exitCode = rawOutput.exit_code;
  } else if (typeof rawOutput === "string") {
    output = rawOutput;
  }

  if (output === undefined) {
    output = extractTextFromContent(content);
  }
  return {
    ...(output !== undefined ? { output: redactSecrets(output, knownSecrets) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function quoteAcpPatchPath(filePath: string): string {
  if (!/[\s"\\]/.test(filePath)) {
    return filePath;
  }
  return `"${filePath.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function buildAcpNewFileDiff(filePath: string, newText: string): string {
  const normalized = newText.replace(/\r\n/g, "\n");
  const lines = normalized.length === 0 ? [] : normalized.replace(/\n$/, "").split("\n");
  const header =
    `diff --git ${quoteAcpPatchPath(`a/${filePath}`)} ${quoteAcpPatchPath(`b/${filePath}`)}\n` +
    `new file mode 100644\n` +
    `--- /dev/null\n` +
    `+++ ${quoteAcpPatchPath(`b/${filePath}`)}\n`;
  if (lines.length === 0) {
    return header;
  }
  return `${header}@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
}

function extractFileChanges(tracked: TrackedAcpToolCall): Array<Record<string, unknown>> {
  const changes: Array<Record<string, unknown>> = [];
  if (tracked.content) {
    for (const item of tracked.content) {
      if (item.type === "diff") {
        const oldText = item.oldText ?? undefined;
        changes.push({
          path: item.path,
          kind: oldText === undefined ? "add" : "update",
          ...(oldText !== undefined ? { old_text: oldText } : {}),
          new_text: item.newText,
        });
      }
    }
  }
  if (changes.length > 0) {
    return changes;
  }
  if (tracked.locations && tracked.locations.length > 0) {
    for (const loc of tracked.locations) {
      changes.push({
        path: loc.path,
        kind: "update",
        ...(typeof loc.line === "number" ? { line: loc.line } : {}),
      });
    }
    return changes;
  }
  if (isRecord(tracked.rawInput)) {
    const targetFile =
      asString(tracked.rawInput.TargetFile) ??
      asString(tracked.rawInput.targetFile) ??
      asString(tracked.rawInput.path) ??
      asString(tracked.rawInput.file_path);
    if (targetFile) {
      changes.push({ path: targetFile, kind: "update" });
    }
  }
  return changes;
}

function buildToolCallUpsert(
  tracked: TrackedAcpToolCall,
  base: {
    readonly thread_id: string;
    readonly run_id: string;
    readonly native_thread_id: string;
    readonly native_turn_id?: string;
  },
  knownSecrets?: ReadonlyArray<string>,
  overrideStatus?: AgentTurnItemStatus,
): RunnerEventPayload {
  const status = overrideStatus ?? mapToolCallStatus(tracked.status);

  if (tracked.kind === "execute") {
    const { command, cwd } = extractCommandFromInput(tracked.rawInput);
    const { output, exitCode } = extractCommandOutput(
      tracked.rawOutput,
      tracked.content,
      knownSecrets,
    );
    // Some ACP agents (e.g. agy) report run_command as completed even when the shell exits non-zero.
    const effectiveStatus: AgentTurnItemStatus =
      status === "completed" && exitCode !== undefined && exitCode !== 0 ? "failed" : status;
    const safeCommand = command ? redactSecrets(command, knownSecrets) : "";
    const title = (safeCommand || redactSecrets(tracked.title, knownSecrets) || "Command").slice(
      0,
      512,
    );
    return {
      ...base,
      kind: "item.upsert",
      data: {
        native_item_id: tracked.toolCallId,
        kind: "command" satisfies AgentTurnItemKind,
        status: effectiveStatus,
        title,
        payload: {
          command: safeCommand,
          ...(cwd ? { cwd: redactSecrets(cwd, knownSecrets) } : {}),
          ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
          ...(output !== undefined ? { output } : {}),
        },
      },
    };
  }

  if (tracked.kind === "edit") {
    const changes = extractFileChanges(tracked);
    const first = changes[0];
    const firstPath = first && typeof first.path === "string" ? first.path : undefined;
    const firstKind = first && typeof first.kind === "string" ? first.kind : undefined;
    const newFileDiff =
      changes.length === 1 &&
      firstPath &&
      firstKind === "add" &&
      typeof first?.new_text === "string"
        ? buildAcpNewFileDiff(firstPath, first.new_text)
        : undefined;
    const defaultTitle = firstPath
      ? firstKind === "add"
        ? `Create ${firstPath}`
        : `Edit ${firstPath}`
      : "File change";
    const rawTitle = tracked.title && tracked.title !== "Tool call" ? tracked.title : defaultTitle;
    const title = redactSecrets(rawTitle, knownSecrets).slice(0, 512);
    return {
      ...base,
      kind: "item.upsert",
      data: {
        native_item_id: tracked.toolCallId,
        kind: "file_change" satisfies AgentTurnItemKind,
        status,
        title,
        payload: {
          changes: redactObject(changes, knownSecrets),
          ...(firstPath ? { path: redactSecrets(firstPath, knownSecrets) } : {}),
          ...(changes.length === 1 && firstKind ? { operation: firstKind } : {}),
          ...(newFileDiff ? { diff: redactSecrets(newFileDiff, knownSecrets) } : {}),
          ...(tracked.rawInput !== undefined
            ? { arguments: redactObject(tracked.rawInput, knownSecrets) }
            : {}),
        },
      },
    };
  }

  const toolName = tracked.name || tracked.title || tracked.kind || "tool";
  const mcpIdentity = extractMcpToolCallIdentity(tracked);
  const textContent = extractTextFromContent(tracked.content);
  const result =
    tracked.rawOutput !== undefined
      ? redactObject(tracked.rawOutput, knownSecrets)
      : textContent !== undefined
        ? redactSecrets(textContent, knownSecrets)
        : undefined;

  return {
    ...base,
    kind: "item.upsert",
    data: {
      native_item_id: tracked.toolCallId,
      kind: "tool_call" satisfies AgentTurnItemKind,
      status,
      title: redactSecrets(tracked.title || toolName, knownSecrets).slice(0, 512),
      payload: {
        tool_name: redactSecrets(toolName, knownSecrets),
        tool_kind: tracked.kind,
        ...(mcpIdentity
          ? {
              mcp_server: redactSecrets(mcpIdentity.server, knownSecrets),
              mcp_tool: redactSecrets(mcpIdentity.tool, knownSecrets),
            }
          : {}),
        ...(tracked.rawInput !== undefined
          ? { arguments: redactObject(tracked.rawInput, knownSecrets) }
          : {}),
        ...(result !== undefined ? { result } : {}),
        ...(tracked.locations && tracked.locations.length > 0
          ? { locations: redactObject(tracked.locations, knownSecrets) }
          : {}),
      },
    },
  };
}

export function terminalizeOpenToolCalls(
  ctx: AcpEventMapperContext,
  terminalStatus: "failed" | "rejected",
): RunnerEventPayload[] {
  const base = {
    thread_id: ctx.threadId,
    run_id: ctx.runId,
    native_thread_id: ctx.nativeThreadId,
    ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
  };
  const events: RunnerEventPayload[] = [];
  for (const tracked of ctx.toolCalls.values()) {
    if (tracked.status !== "pending" && tracked.status !== "in_progress") {
      continue;
    }
    tracked.status = "failed";
    const effectiveTracked = ctx.normalizeToolCall
      ? ctx.normalizeToolCall({ ...tracked })
      : tracked;
    events.push(buildToolCallUpsert(effectiveTracked, base, ctx.knownSecrets, terminalStatus));
  }
  return events;
}

export function mapAcpSessionUpdate(
  update: SessionNotification["update"],
  ctx: AcpEventMapperContext,
): RunnerEventPayload[] {
  const base = {
    thread_id: ctx.threadId,
    run_id: ctx.runId,
    native_thread_id: ctx.nativeThreadId,
    ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
  };

  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      if (update.content.type !== "text" || update.content.text.length === 0) {
        return [];
      }
      const events: RunnerEventPayload[] = [];
      events.push(...flushActiveReasoning(ctx));
      const messageId = asString(update.messageId);
      if (!ctx.textStream) {
        ctx.textStream = { buffer: "", ...(messageId ? { itemId: messageId } : {}) };
      } else if (messageId) {
        ctx.textStream.itemId = messageId;
      }
      const safeDelta = pushStreamChunk(ctx.textStream, update.content.text, ctx.knownSecrets);
      if (safeDelta.length > 0) {
        events.push({
          ...base,
          kind: "text.delta",
          data: {
            delta: safeDelta,
            ...(ctx.textStream.itemId ? { native_item_id: ctx.textStream.itemId } : {}),
          },
        });
      }
      return events;
    }

    case "agent_thought_chunk": {
      if (update.content.type !== "text" || update.content.text.length === 0) {
        return [];
      }
      const messageId = asString(update.messageId);
      const events: RunnerEventPayload[] = [];
      if (
        ctx.activeReasoning &&
        messageId &&
        ctx.activeReasoning.itemId &&
        ctx.activeReasoning.itemId !== messageId
      ) {
        events.push(...flushActiveReasoning(ctx));
      }
      if (!ctx.reasoningStream) {
        ctx.reasoningStream = { buffer: "", ...(messageId ? { itemId: messageId } : {}) };
      } else if (!ctx.reasoningStream.itemId && messageId) {
        ctx.reasoningStream.itemId = messageId;
      }
      if (!ctx.activeReasoning) {
        ctx.activeReasoning = {
          ...(messageId ? { itemId: messageId } : {}),
          text: "",
        };
      } else if (!ctx.activeReasoning.itemId && messageId) {
        ctx.activeReasoning.itemId = messageId;
      }
      const safeDelta = pushStreamChunk(ctx.reasoningStream, update.content.text, ctx.knownSecrets);
      if (safeDelta.length > 0) {
        ctx.activeReasoning.text += safeDelta;
        events.push({
          ...base,
          kind: "reasoning.delta",
          data: {
            delta: safeDelta,
            ...(ctx.activeReasoning.itemId ? { native_item_id: ctx.activeReasoning.itemId } : {}),
          },
        });
      }
      return events;
    }

    case "tool_call": {
      const events: RunnerEventPayload[] = [];
      events.push(...flushActiveReasoning(ctx));
      const prev = ctx.toolCalls.get(update.toolCallId);
      const updateMeta = isRecord((update as { _meta?: unknown })._meta)
        ? ((update as { _meta: Record<string, unknown> })._meta)
        : undefined;
      const mergedMeta =
        prev?.meta || updateMeta ? { ...(prev?.meta ?? {}), ...(updateMeta ?? {}) } : undefined;
      const rawTracked: TrackedAcpToolCall = {
        toolCallId: update.toolCallId,
        title: update.title || prev?.title || "Tool call",
        kind: update.kind ?? prev?.kind ?? "other",
        status: update.status ?? prev?.status ?? "pending",
        ...(update.name ? { name: update.name } : prev?.name ? { name: prev.name } : {}),
        ...(mergedMeta ? { meta: mergedMeta } : {}),
        ...(update.rawInput !== undefined
          ? { rawInput: update.rawInput }
          : prev?.rawInput !== undefined
            ? { rawInput: prev.rawInput }
            : {}),
        ...(update.rawOutput !== undefined
          ? { rawOutput: update.rawOutput }
          : prev?.rawOutput !== undefined
            ? { rawOutput: prev.rawOutput }
            : {}),
        ...(update.content !== undefined
          ? { content: update.content }
          : prev?.content !== undefined
            ? { content: prev.content }
            : {}),
        ...(update.locations !== undefined
          ? { locations: update.locations }
          : prev?.locations !== undefined
            ? { locations: prev.locations }
            : {}),
      };
      const tracked = ctx.normalizeToolCall ? ctx.normalizeToolCall(rawTracked) : rawTracked;
      ctx.toolCalls.set(update.toolCallId, tracked);
      events.push(buildToolCallUpsert(tracked, base, ctx.knownSecrets));
      return events;
    }

    case "tool_call_update": {
      const events: RunnerEventPayload[] = [];
      events.push(...flushActiveReasoning(ctx));
      const prev = ctx.toolCalls.get(update.toolCallId);
      const updateMeta = isRecord((update as { _meta?: unknown })._meta)
        ? ((update as { _meta: Record<string, unknown> })._meta)
        : undefined;
      const mergedMeta =
        prev?.meta || updateMeta ? { ...(prev?.meta ?? {}), ...(updateMeta ?? {}) } : undefined;
      const rawTracked: TrackedAcpToolCall = {
        toolCallId: update.toolCallId,
        title: update.title ?? prev?.title ?? "Tool call",
        kind: update.kind ?? prev?.kind ?? "other",
        status: update.status ?? prev?.status ?? "in_progress",
        ...(update.name ? { name: update.name } : prev?.name ? { name: prev.name } : {}),
        ...(mergedMeta ? { meta: mergedMeta } : {}),
        ...(update.rawInput !== undefined
          ? { rawInput: update.rawInput }
          : prev?.rawInput !== undefined
            ? { rawInput: prev.rawInput }
            : {}),
        ...(update.rawOutput !== undefined
          ? { rawOutput: update.rawOutput }
          : prev?.rawOutput !== undefined
            ? { rawOutput: prev.rawOutput }
            : {}),
        ...(update.content !== undefined && update.content !== null
          ? { content: update.content }
          : prev?.content !== undefined
            ? { content: prev.content }
            : {}),
        ...(update.locations !== undefined && update.locations !== null
          ? { locations: update.locations }
          : prev?.locations !== undefined
            ? { locations: prev.locations }
            : {}),
      };
      const tracked = ctx.normalizeToolCall ? ctx.normalizeToolCall(rawTracked) : rawTracked;
      ctx.toolCalls.set(update.toolCallId, tracked);
      events.push(buildToolCallUpsert(tracked, base, ctx.knownSecrets));
      return events;
    }

    case "plan": {
      const events: RunnerEventPayload[] = [];
      events.push(...flushActiveReasoning(ctx));
      const steps = update.entries.map((entry, idx) => ({
        id: `step-${idx + 1}`,
        text: redactSecrets(entry.content, ctx.knownSecrets),
        status: mapPlanEntryStatus(entry.status),
        priority: entry.priority,
      }));
      const allCompleted = steps.length > 0 && steps.every((s) => s.status === "completed");
      events.push({
        ...base,
        kind: "item.upsert",
        data: {
          native_item_id: `plan:${ctx.nativeTurnId ?? ctx.runId}`,
          kind: "plan" satisfies AgentTurnItemKind,
          status: (allCompleted ? "completed" : "running") satisfies AgentTurnItemStatus,
          title: "Plan",
          payload: { steps },
        },
      });
      return events;
    }

    case "plan_update": {
      const events: RunnerEventPayload[] = [];
      events.push(...flushActiveReasoning(ctx));
      if (update.plan.type === "markdown") {
        events.push({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: update.plan.planId,
            kind: "plan" satisfies AgentTurnItemKind,
            status: "running" satisfies AgentTurnItemStatus,
            title: "Plan",
            payload: {
              markdown: redactSecrets(update.plan.content, ctx.knownSecrets),
              ...(update.plan.path
                ? { path: redactSecrets(update.plan.path, ctx.knownSecrets) }
                : {}),
            },
          },
        });
        return events;
      }
      const steps = update.plan.entries.map((entry, idx) => ({
        id: `step-${idx + 1}`,
        text: redactSecrets(entry.content, ctx.knownSecrets),
        status: mapPlanEntryStatus(entry.status),
        priority: entry.priority,
      }));
      const allCompleted = steps.length > 0 && steps.every((s) => s.status === "completed");
      events.push({
        ...base,
        kind: "item.upsert",
        data: {
          native_item_id: update.plan.planId,
          kind: "plan" satisfies AgentTurnItemKind,
          status: (allCompleted ? "completed" : "running") satisfies AgentTurnItemStatus,
          title: "Plan",
          payload: { steps },
        },
      });
      return events;
    }

    default:
      return [];
  }
}
