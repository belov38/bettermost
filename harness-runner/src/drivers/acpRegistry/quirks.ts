// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import type {
  PermissionOption,
  RequestPermissionRequest,
  SessionNotification,
} from "@agentclientprotocol/sdk";

import type { TrackedAcpToolCall } from "../acp/eventMapper.js";

export type AcpQuirkProfile = "auto" | "none" | "devin" | "copilot" | "kimi" | "gemini";

const COMMAND_CODE_EXECUTABLES = /^(?:cmdc|command-code|commandcode)(?:\.exe)?$/iu;
const COMMAND_CODE_ENTRY_POINTS = [
  /(?:^|[\\/])node_modules[\\/]command-code[\\/]/iu,
  /(?:^|[\\/])command-code[\\/]dist[\\/](?:index|cli)\.mjs$/iu,
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function inferAcpQuirkProfile(
  agentId: string,
  executable?: string,
): Exclude<AcpQuirkProfile, "auto"> {
  const haystack = `${agentId} ${executable ?? ""}`.toLowerCase();
  if (haystack.includes("devin")) return "devin";
  if (haystack.includes("copilot")) return "copilot";
  if (haystack.includes("kimi")) return "kimi";
  if (haystack.includes("gemini")) return "gemini";
  return "none";
}

export function resolveAcpQuirkProfile(
  configured: AcpQuirkProfile | undefined,
  agentId: string,
  executable?: string,
): Exclude<AcpQuirkProfile, "auto"> {
  if (!configured || configured === "auto") {
    return inferAcpQuirkProfile(agentId, executable);
  }
  return configured;
}

/**
 * Devin sends streaming message IDs in `_meta["cognition.ai/streamingMessageId"]`
 * and subagent routing in `_meta["cognition.ai/subagent_context"]`.
 */
export function normalizeDevinSessionUpdate(
  notification: SessionNotification,
): SessionNotification {
  const update = notification.update;
  const meta = asRecord("_meta" in update ? (update as { _meta?: unknown })._meta : undefined);
  const parentAgentId = asRecord(meta?.["cognition.ai/subagent_context"])?.parentAgentId;
  const routed =
    typeof parentAgentId === "string" && parentAgentId !== "root"
      ? { ...notification, sessionId: parentAgentId }
      : notification;
  const messageId = meta?.["cognition.ai/streamingMessageId"];
  if (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    typeof messageId === "string"
  ) {
    return { ...routed, update: { ...update, messageId } };
  }
  return routed;
}

/**
 * Devin sometimes reports generic `"Tool"` titles while carrying the real inference tool
 * name in `_meta["cognition.ai/inferenceToolName"]`.
 */
export function normalizeDevinToolCall(tracked: TrackedAcpToolCall): TrackedAcpToolCall {
  const name = tracked.meta?.["cognition.ai/inferenceToolName"];
  return typeof name === "string" && name.trim().length > 0 && (!tracked.title || tracked.title === "Tool")
    ? { ...tracked, title: name.trim() }
    : tracked;
}

/**
 * Devin's plan exit offers `plan_bypass` alongside normal `allow_once` options in no
 * guaranteed order; filter it out so auto-approval never selects bypass unintentionally.
 */
export function devinAnswerablePermissionOptions(
  request: RequestPermissionRequest,
): ReadonlyArray<PermissionOption> {
  const filtered = request.options.filter((option) => option.optionId.trim() !== "plan_bypass");
  return filtered.length > 0 ? filtered : request.options;
}

/**
 * Adapted from T3 Code `mcpTransport.ts`: Command Code prefers HTTP MCP transport over stdio bridges.
 */
export function prefersHttpMcpTransport(
  executable: string,
  args: ReadonlyArray<string>,
): boolean {
  const basename = executable.split(/[\\/]/u).pop() ?? "";
  return (
    COMMAND_CODE_EXECUTABLES.test(basename) ||
    args.some((argument) =>
      COMMAND_CODE_ENTRY_POINTS.some((pattern) => pattern.test(argument)),
    )
  );
}
