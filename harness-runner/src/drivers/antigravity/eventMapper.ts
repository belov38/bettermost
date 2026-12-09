// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ 7970cede136f, MIT License, Copyright (c) T3 Tools).
import type {
  PlanEntryStatus,
  SessionNotification,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk";

import { redactObject, redactSecrets } from "../../core/redact.js";
import type {
  AgentTurnItemKind,
  AgentTurnItemStatus,
  RunnerEventPayload,
} from "../../protocol/types.js";

export interface TrackedAntigravityToolCall {
  toolCallId: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  name?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ReadonlyArray<ToolCallContent>;
  locations?: ReadonlyArray<ToolCallLocation>;
}

export interface ActiveReasoningState {
  itemId?: string;
  text: string;
}

export interface AntigravityEventMapperContext {
  readonly threadId: string;
  readonly runId: string;
  readonly nativeThreadId: string;
  readonly nativeTurnId?: string;
  readonly toolCalls: Map<string, TrackedAntigravityToolCall>;
  readonly knownSecrets?: ReadonlyArray<string>;
  activeReasoning?: ActiveReasoningState;
}

export function flushActiveReasoning(
  ctx: AntigravityEventMapperContext,
): RunnerEventPayload | undefined {
  const active = ctx.activeReasoning;
  if (!active) {
    return undefined;
  }
  ctx.activeReasoning = undefined;
  return {
    kind: "reasoning.done",
    thread_id: ctx.threadId,
    run_id: ctx.runId,
    native_thread_id: ctx.nativeThreadId,
    ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
    data: {
      ...(active.itemId ? { native_item_id: active.itemId } : {}),
      summary: active.text,
    },
  };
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

function extractFileChanges(tracked: TrackedAntigravityToolCall): Array<Record<string, unknown>> {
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
  tracked: TrackedAntigravityToolCall,
  base: {
    readonly thread_id: string;
    readonly run_id: string;
    readonly native_thread_id: string;
    readonly native_turn_id?: string;
  },
  knownSecrets?: ReadonlyArray<string>,
): RunnerEventPayload {
  const status = mapToolCallStatus(tracked.status);

  if (tracked.kind === "execute") {
    const { command, cwd } = extractCommandFromInput(tracked.rawInput);
    const { output, exitCode } = extractCommandOutput(
      tracked.rawOutput,
      tracked.content,
      knownSecrets,
    );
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
        status,
        title,
        payload: {
          command: safeCommand,
          ...(cwd ? { cwd } : {}),
          ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
          ...(output !== undefined ? { output } : {}),
        },
      },
    };
  }

  if (tracked.kind === "edit") {
    const changes = extractFileChanges(tracked);
    const firstPath = changes[0] && typeof changes[0].path === "string" ? changes[0].path : undefined;
    const rawTitle = tracked.title || (firstPath ? `Edit ${firstPath}` : "File change");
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
          ...(tracked.rawInput !== undefined
            ? { arguments: redactObject(tracked.rawInput, knownSecrets) }
            : {}),
        },
      },
    };
  }

  const toolName = tracked.name || tracked.title || tracked.kind || "tool";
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
        ...(tracked.rawInput !== undefined
          ? { arguments: redactObject(tracked.rawInput, knownSecrets) }
          : {}),
        ...(result !== undefined ? { result } : {}),
        ...(tracked.locations && tracked.locations.length > 0
          ? { locations: tracked.locations }
          : {}),
      },
    },
  };
}

export function mapSessionUpdate(
  update: SessionNotification["update"],
  ctx: AntigravityEventMapperContext,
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
      const done = flushActiveReasoning(ctx);
      if (done) events.push(done);
      const messageId = asString(update.messageId);
      events.push({
        ...base,
        kind: "text.delta",
        data: {
          delta: update.content.text,
          ...(messageId ? { native_item_id: messageId } : {}),
        },
      });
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
        const done = flushActiveReasoning(ctx);
        if (done) events.push(done);
      }
      if (!ctx.activeReasoning) {
        ctx.activeReasoning = {
          ...(messageId ? { itemId: messageId } : {}),
          text: update.content.text,
        };
      } else {
        ctx.activeReasoning.text += update.content.text;
        if (!ctx.activeReasoning.itemId && messageId) {
          ctx.activeReasoning.itemId = messageId;
        }
      }
      events.push({
        ...base,
        kind: "reasoning.delta",
        data: {
          delta: update.content.text,
          ...(messageId ? { native_item_id: messageId } : {}),
        },
      });
      return events;
    }

    case "tool_call": {
      const events: RunnerEventPayload[] = [];
      const done = flushActiveReasoning(ctx);
      if (done) events.push(done);
      const prev = ctx.toolCalls.get(update.toolCallId);
      const tracked: TrackedAntigravityToolCall = {
        toolCallId: update.toolCallId,
        title: update.title || prev?.title || "Tool call",
        kind: update.kind ?? prev?.kind ?? "other",
        status: update.status ?? prev?.status ?? "pending",
        ...(update.name ? { name: update.name } : prev?.name ? { name: prev.name } : {}),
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
      ctx.toolCalls.set(update.toolCallId, tracked);
      events.push(buildToolCallUpsert(tracked, base, ctx.knownSecrets));
      return events;
    }

    case "tool_call_update": {
      const events: RunnerEventPayload[] = [];
      const done = flushActiveReasoning(ctx);
      if (done) events.push(done);
      const prev = ctx.toolCalls.get(update.toolCallId);
      const tracked: TrackedAntigravityToolCall = {
        toolCallId: update.toolCallId,
        title: update.title ?? prev?.title ?? "Tool call",
        kind: update.kind ?? prev?.kind ?? "other",
        status: update.status ?? prev?.status ?? "in_progress",
        ...(update.name ? { name: update.name } : prev?.name ? { name: prev.name } : {}),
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
      ctx.toolCalls.set(update.toolCallId, tracked);
      events.push(buildToolCallUpsert(tracked, base, ctx.knownSecrets));
      return events;
    }

    case "plan": {
      const events: RunnerEventPayload[] = [];
      const done = flushActiveReasoning(ctx);
      if (done) events.push(done);
      const steps = update.entries.map((entry, idx) => ({
        id: `step-${idx + 1}`,
        text: entry.content,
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
      const done = flushActiveReasoning(ctx);
      if (done) events.push(done);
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
              markdown: update.plan.content,
              ...(update.plan.path ? { path: update.plan.path } : {}),
            },
          },
        });
        return events;
      }
      const steps = update.plan.entries.map((entry, idx) => ({
        id: `step-${idx + 1}`,
        text: entry.content,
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
