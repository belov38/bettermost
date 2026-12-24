import * as crypto from "node:crypto";

import type {
  AckedRunRef,
  AgentDriverKind,
  AgentInteractionMode,
  AgentRuntimeMode,
  AgentRuntimeRequestResolutionStatus,
  ContextHandoff,
  HandoffTurn,
  ProviderAuthMethod,
  RunnerFrame,
  ServerAckPayload,
  ServerFrame,
  ServerGenerateTitlePayload,
  ServerInterruptTurnPayload,
  ServerProbeProvidersPayload,
  ServerProviderAuthCancelPayload,
  ServerProviderAuthStartPayload,
  ServerProviderAuthSubmitPayload,
  ServerRespondRequestPayload,
  ServerStartTurnPayload,
  ServerSteerTurnPayload,
  ServerUnloadThreadPayload,
  TurnAttachment,
  WireEnvelope,
} from "./types.js";

const VALID_DRIVERS = new Set<string>(["codex", "claude", "opencode", "antigravity", "acp"]);
const VALID_AUTH_METHODS = new Set<string>([
  "device_code",
  "browser_callback",
  "api_key",
  "upstream_api_key",
  "sign_out",
]);
const VALID_RUNTIME_MODES = new Set<string>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const VALID_INTERACTION_MODES = new Set<string>(["default", "plan"]);
const VALID_REQUEST_STATUSES = new Set<string>(["approved", "rejected", "answered"]);
const VALID_HANDOFF_REASONS = new Set<string>(["driver_switch", "session_lost"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(obj: Record<string, unknown>, field: string): string {
  const val = obj[field];
  if (typeof val !== "string" || val.length === 0) {
    throw new Error(`Protocol validation error: missing or invalid string field "${field}"`);
  }
  return val;
}

function optionalString(obj: Record<string, unknown>, field: string): string | undefined {
  const val = obj[field];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new Error(`Protocol validation error: field "${field}" must be a string`);
  }
  return val;
}

function optionalBoolean(obj: Record<string, unknown>, field: string): boolean | undefined {
  const val = obj[field];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "boolean") {
    throw new Error(`Protocol validation error: field "${field}" must be a boolean`);
  }
  return val;
}

function requireDriverKind(obj: Record<string, unknown>, field = "driver_kind"): AgentDriverKind {
  const val = requireString(obj, field);
  if (!VALID_DRIVERS.has(val)) {
    throw new Error(`Protocol validation error: invalid ${field} "${val}"`);
  }
  return val as AgentDriverKind;
}

function parseRuntimeMode(obj: Record<string, unknown>): AgentRuntimeMode {
  const raw = optionalString(obj, "runtime_mode") ?? "full-access";
  if (!VALID_RUNTIME_MODES.has(raw)) {
    throw new Error(`Protocol validation error: invalid runtime_mode "${raw}"`);
  }
  return raw as AgentRuntimeMode;
}

function parseInteractionMode(obj: Record<string, unknown>): AgentInteractionMode {
  const raw = optionalString(obj, "interaction_mode") ?? "default";
  if (!VALID_INTERACTION_MODES.has(raw)) {
    throw new Error(`Protocol validation error: invalid interaction_mode "${raw}"`);
  }
  return raw as AgentInteractionMode;
}

function parseHandoff(raw: unknown): ContextHandoff | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Protocol validation error: "handoff" must be an object`);
  }
  const reason = requireString(raw, "reason");
  if (!VALID_HANDOFF_REASONS.has(reason)) {
    throw new Error(`Protocol validation error: invalid handoff reason "${reason}"`);
  }
  const summary = typeof raw.summary === "string" ? raw.summary : "";
  const recentTurnsRaw = raw.recent_turns;
  const recent_turns: HandoffTurn[] = [];
  if (Array.isArray(recentTurnsRaw)) {
    for (const item of recentTurnsRaw) {
      if (!isRecord(item)) continue;
      const role = typeof item.role === "string" ? item.role : "user";
      const content = typeof item.content === "string" ? item.content : "";
      recent_turns.push({
        role,
        content,
        ...(typeof item.run_id === "string" ? { run_id: item.run_id } : {}),
        ...(typeof item.status === "string" ? { status: item.status } : {}),
      });
    }
  }
  return {
    reason: reason as ContextHandoff["reason"],
    summary,
    recent_turns,
  };
}

function parseAttachments(raw: unknown): ReadonlyArray<TurnAttachment> | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error(`Protocol validation error: "attachments" must be an array`);
  }
  const out: TurnAttachment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    out.push({
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.mime_type === "string" ? { mime_type: item.mime_type } : {}),
      ...(typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0
        ? { size: item.size }
        : {}),
      ...(typeof item.path === "string" ? { path: item.path } : {}),
      ...(typeof item.url === "string" ? { url: item.url } : {}),
    });
  }
  return out;
}

function parseAckedRuns(raw: unknown): ReadonlyArray<AckedRunRef> | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error(`Protocol validation error: "acked_runs" must be an array`);
  }
  return raw.map((item) => {
    if (!isRecord(item)) {
      throw new Error(`Protocol validation error: acked_runs entry must be an object`);
    }
    const run_id = requireString(item, "run_id");
    const last_acked_seq = item.last_acked_seq;
    if (typeof last_acked_seq !== "number" || !Number.isInteger(last_acked_seq) || last_acked_seq < 0) {
      throw new Error(`Protocol validation error: invalid last_acked_seq for run "${run_id}"`);
    }
    return { run_id, last_acked_seq };
  });
}

export function makeMessageId(): string {
  return `msg_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function makeFrame<TType extends RunnerFrame["type"], TPayload>(
  type: TType,
  payload: TPayload,
  options?: { readonly id?: string; readonly ts?: number; readonly seq?: number },
): WireEnvelope<TType, TPayload> {
  return {
    id: options?.id ?? makeMessageId(),
    type,
    ts: options?.ts ?? Date.now(),
    ...(options?.seq !== undefined ? { seq: options.seq } : {}),
    payload,
  };
}

export function encodeFrame(frame: WireEnvelope<string, unknown>): string {
  return JSON.stringify(frame);
}

export function decodeServerFrame(raw: string): ServerFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Protocol validation error: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  if (!isRecord(parsed)) {
    throw new Error("Protocol validation error: frame must be a JSON object");
  }

  const id = requireString(parsed, "id");
  const type = requireString(parsed, "type");
  const ts = parsed.ts;
  if (typeof ts !== "number" || !Number.isFinite(ts)) {
    throw new Error(`Protocol validation error: missing or invalid numeric field "ts"`);
  }
  const seq = parsed.seq;
  if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0)) {
    throw new Error(`Protocol validation error: invalid "seq"`);
  }
  const payload = parsed.payload;
  if (!isRecord(payload)) {
    throw new Error(`Protocol validation error: missing or invalid object field "payload"`);
  }

  const base = {
    id,
    ts,
    ...(seq !== undefined ? { seq } : {}),
  };

  switch (type) {
    case "server.ack": {
      const ackSeq = payload.ack_seq;
      if (ackSeq !== undefined && (typeof ackSeq !== "number" || !Number.isInteger(ackSeq) || ackSeq < 0)) {
        throw new Error(`Protocol validation error: invalid "ack_seq"`);
      }
      const ackPayload: ServerAckPayload = {
        ...(optionalString(payload, "run_id") ? { run_id: optionalString(payload, "run_id") } : {}),
        ...(ackSeq !== undefined ? { ack_seq: ackSeq } : {}),
        ...(parseAckedRuns(payload.acked_runs) ? { acked_runs: parseAckedRuns(payload.acked_runs) } : {}),
        ...(optionalString(payload, "ref_id") ? { ref_id: optionalString(payload, "ref_id") } : {}),
        ...(optionalString(payload, "error") ? { error: optionalString(payload, "error") } : {}),
      };
      return { ...base, type: "server.ack", payload: ackPayload };
    }

    case "server.start_turn": {
      const prompt = typeof payload.prompt === "string" ? payload.prompt : undefined;
      if (prompt === undefined) {
        throw new Error(`Protocol validation error: missing string field "prompt"`);
      }
      const startPayload: ServerStartTurnPayload = {
        run_id: requireString(payload, "run_id"),
        thread_id: requireString(payload, "thread_id"),
        driver_kind: requireDriverKind(payload),
        ...(optionalString(payload, "provider_instance_id")
          ? { provider_instance_id: optionalString(payload, "provider_instance_id") }
          : {}),
        ...(optionalString(payload, "instance_key")
          ? { instance_key: optionalString(payload, "instance_key") }
          : {}),
        ...(optionalString(payload, "native_thread_id")
          ? { native_thread_id: optionalString(payload, "native_thread_id") }
          : {}),
        ...(optionalString(payload, "model") ? { model: optionalString(payload, "model") } : {}),
        ...(optionalString(payload, "reasoning_effort")
          ? { reasoning_effort: optionalString(payload, "reasoning_effort") }
          : {}),
        runtime_mode: parseRuntimeMode(payload),
        interaction_mode: parseInteractionMode(payload),
        ...(optionalString(payload, "cwd") !== undefined
          ? { cwd: optionalString(payload, "cwd") }
          : {}),
        prompt,
        ...(parseAttachments(payload.attachments)
          ? { attachments: parseAttachments(payload.attachments) }
          : {}),
        ...(parseHandoff(payload.handoff) ? { handoff: parseHandoff(payload.handoff) } : {}),
        ...(optionalString(payload, "scoped_run_token")
          ? { scoped_run_token: optionalString(payload, "scoped_run_token") }
          : {}),
        ...(optionalString(payload, "api_base_url")
          ? { api_base_url: optionalString(payload, "api_base_url") }
          : {}),
        ...(optionalString(payload, "mcp_url")
          ? { mcp_url: optionalString(payload, "mcp_url") }
          : {}),
        ...(optionalBoolean(payload, "background_compaction_enabled") !== undefined
          ? { background_compaction_enabled: optionalBoolean(payload, "background_compaction_enabled") }
          : {}),
      };
      return { ...base, type: "server.start_turn", payload: startPayload };
    }

    case "server.steer_turn": {
      const steerPayload: ServerSteerTurnPayload = {
        run_id: requireString(payload, "run_id"),
        thread_id: requireString(payload, "thread_id"),
        message: requireString(payload, "message"),
        ...(optionalString(payload, "steer_id")
          ? { steer_id: optionalString(payload, "steer_id") }
          : {}),
      };
      return { ...base, type: "server.steer_turn", payload: steerPayload };
    }

    case "server.interrupt_turn": {
      const interruptPayload: ServerInterruptTurnPayload = {
        run_id: requireString(payload, "run_id"),
        thread_id: requireString(payload, "thread_id"),
        ...(optionalString(payload, "reason") ? { reason: optionalString(payload, "reason") } : {}),
      };
      return { ...base, type: "server.interrupt_turn", payload: interruptPayload };
    }

    case "server.respond_request": {
      const status = requireString(payload, "status");
      if (!VALID_REQUEST_STATUSES.has(status)) {
        throw new Error(`Protocol validation error: invalid request response status "${status}"`);
      }
      const response = payload.response === undefined ? {} : payload.response;
      if (!isRecord(response)) {
        throw new Error(`Protocol validation error: "response" must be an object`);
      }
      const respondPayload: ServerRespondRequestPayload = {
        request_id: requireString(payload, "request_id"),
        run_id: requireString(payload, "run_id"),
        thread_id: requireString(payload, "thread_id"),
        native_request_id: requireString(payload, "native_request_id"),
        status: status as AgentRuntimeRequestResolutionStatus,
        response,
        ...(parseAttachments(payload.attachments)
          ? { attachments: parseAttachments(payload.attachments) }
          : {}),
        ...(optionalString(payload, "scoped_run_token")
          ? { scoped_run_token: optionalString(payload, "scoped_run_token") }
          : {}),
        ...(optionalString(payload, "api_base_url")
          ? { api_base_url: optionalString(payload, "api_base_url") }
          : {}),
      };
      return { ...base, type: "server.respond_request", payload: respondPayload };
    }

    case "server.unload_thread": {
      const unloadPayload: ServerUnloadThreadPayload = {
        thread_id: requireString(payload, "thread_id"),
        driver_kind: requireDriverKind(payload),
        ...(optionalString(payload, "instance_key")
          ? { instance_key: optionalString(payload, "instance_key") }
          : {}),
        ...(optionalString(payload, "native_thread_id")
          ? { native_thread_id: optionalString(payload, "native_thread_id") }
          : {}),
      };
      return { ...base, type: "server.unload_thread", payload: unloadPayload };
    }

    case "server.generate_title": {
      const promptExcerpt =
        typeof payload.prompt_excerpt === "string" ? payload.prompt_excerpt : "";
      const responseExcerpt =
        typeof payload.response_excerpt === "string" ? payload.response_excerpt : "";
      const titlePayload: ServerGenerateTitlePayload = {
        thread_id: requireString(payload, "thread_id"),
        driver_kind: requireDriverKind(payload),
        ...(optionalString(payload, "instance_key")
          ? { instance_key: optionalString(payload, "instance_key") }
          : {}),
        ...(optionalString(payload, "model") ? { model: optionalString(payload, "model") } : {}),
        prompt_excerpt: promptExcerpt,
        response_excerpt: responseExcerpt,
      };
      return { ...base, type: "server.generate_title", payload: titlePayload };
    }

    case "server.probe_providers": {
      let drivers: AgentDriverKind[] | undefined;
      if (payload.drivers !== undefined && payload.drivers !== null) {
        if (!Array.isArray(payload.drivers)) {
          throw new Error(`Protocol validation error: "drivers" must be an array`);
        }
        drivers = payload.drivers.map((d) => {
          if (typeof d !== "string" || !VALID_DRIVERS.has(d)) {
            throw new Error(`Protocol validation error: invalid driver "${String(d)}"`);
          }
          return d as AgentDriverKind;
        });
      }
      const probePayload: ServerProbeProvidersPayload = {
        ...(drivers ? { drivers } : {}),
      };
      return { ...base, type: "server.probe_providers", payload: probePayload };
    }

    case "server.provider_auth.start": {
      const methodRaw = requireString(payload, "method");
      if (!VALID_AUTH_METHODS.has(methodRaw)) {
        throw new Error(`Protocol validation error: invalid auth method "${methodRaw}"`);
      }
      const ttlRaw = payload.ttl_seconds;
      let ttl_seconds: number | undefined;
      if (ttlRaw !== undefined && ttlRaw !== null) {
        if (typeof ttlRaw !== "number" || !Number.isFinite(ttlRaw) || ttlRaw <= 0) {
          throw new Error(`Protocol validation error: invalid "ttl_seconds"`);
        }
        ttl_seconds = Math.floor(ttlRaw);
      }
      const startAuthPayload: ServerProviderAuthStartPayload = {
        attempt_id: requireString(payload, "attempt_id"),
        driver_kind: requireDriverKind(payload),
        instance_key: optionalString(payload, "instance_key") ?? "default",
        method: methodRaw as ProviderAuthMethod,
        ...(optionalString(payload, "upstream_id")
          ? { upstream_id: optionalString(payload, "upstream_id") }
          : {}),
        ...(optionalString(payload, "api_key") !== undefined
          ? { api_key: optionalString(payload, "api_key") }
          : {}),
        ...(ttl_seconds !== undefined ? { ttl_seconds } : {}),
      };
      return { ...base, type: "server.provider_auth.start", payload: startAuthPayload };
    }

    case "server.provider_auth.submit": {
      const submitAuthPayload: ServerProviderAuthSubmitPayload = {
        attempt_id: requireString(payload, "attempt_id"),
        callback_url: requireString(payload, "callback_url"),
      };
      return { ...base, type: "server.provider_auth.submit", payload: submitAuthPayload };
    }

    case "server.provider_auth.cancel": {
      const cancelAuthPayload: ServerProviderAuthCancelPayload = {
        attempt_id: requireString(payload, "attempt_id"),
      };
      return { ...base, type: "server.provider_auth.cancel", payload: cancelAuthPayload };
    }

    default:
      throw new Error(`Protocol validation error: unknown server frame type "${type}"`);
  }
}
