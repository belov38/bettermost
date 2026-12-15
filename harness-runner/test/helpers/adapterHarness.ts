import {
  type DriverCapabilities,
  type HarnessDriver,
  type InterruptTurnParams,
  type ProviderSnapshot,
  type RespondRequestParams,
  type StartTurnParams,
  type SteerTurnParams,
  type UnloadThreadParams,
} from "../../src/core/driver.js";
import type { TurnMcpConfig } from "../../src/core/mcp.js";
import { getKnownSecrets } from "../../src/core/redact.js";
import { SessionManager, type RunnerEventSink } from "../../src/core/sessionManager.js";
import {
  TERMINAL_RUN_EVENT_KINDS,
  type AgentDriverKind,
  type AgentInteractionMode,
  type AgentProviderInstance,
  type AgentRuntimeMode,
  type AgentRuntimeRequestResolutionStatus,
  type ContextHandoff,
  type RunnerEventKind,
  type RunnerEventPayload,
  type TurnAttachment,
} from "../../src/protocol/types.js";

export type RunnerEventOf<K extends RunnerEventKind> = RunnerEventPayload & {
  readonly kind: K;
};

export type TerminalRunnerEventKind = "run.completed" | "run.interrupted" | "run.failed";

export type TerminalRunnerEvent = RunnerEventOf<TerminalRunnerEventKind>;

const POST_TERMINAL_FORBIDDEN_KINDS: ReadonlySet<RunnerEventKind> = new Set([
  "text.delta",
  "reasoning.delta",
  "reasoning.done",
  "item.upsert",
  "request.opened",
]);

const MUST_FOLLOW_STARTED_KINDS: ReadonlySet<RunnerEventKind> = new Set([
  "text.delta",
  "reasoning.delta",
  "reasoning.done",
  "item.upsert",
  "request.opened",
]);

export function isTerminalRunnerEvent(event: RunnerEventPayload): event is TerminalRunnerEvent {
  return TERMINAL_RUN_EVENT_KINDS.has(event.kind);
}

function requestKey(runId: string, nativeRequestId: string): string {
  return `${runId}\u0000${nativeRequestId}`;
}

function extractNativeRequestId(event: RunnerEventPayload): string | undefined {
  const id = event.data.native_request_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function collectStrings(
  value: unknown,
  out: string[],
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return;
  }
  if (value instanceof Error) {
    out.push(value.name, value.message);
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, seen);
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    out.push(k);
    collectStrings(v, out, seen);
  }
}

function previewText(value: unknown, maxLen = 60): string {
  if (typeof value !== "string") return "";
  const clipped = value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;
  return JSON.stringify(clipped);
}

export function formatRunnerEvents(events: ReadonlyArray<RunnerEventPayload>): string {
  if (events.length === 0) {
    return "  (none)";
  }
  return events
    .map((event, index) => {
      const runTag = event.run_id ? ` run=${event.run_id}` : "";
      const nativeTag = event.native_thread_id ? ` native=${event.native_thread_id}` : "";
      switch (event.kind) {
        case "text.delta":
        case "reasoning.delta":
          return `  [${index}] ${event.kind}${runTag} delta=${previewText(event.data.delta)}`;
        case "item.upsert":
          return `  [${index}] item.upsert${runTag} kind=${String(event.data.kind ?? "?")} status=${String(event.data.status ?? "?")} id=${String(event.data.native_item_id ?? "?")}`;
        case "request.opened":
          return `  [${index}] request.opened${runTag} kind=${String(event.data.kind ?? "?")} req=${String(event.data.native_request_id ?? "?")}`;
        case "request.expired":
          return `  [${index}] request.expired${runTag} req=${String(event.data.native_request_id ?? "?")} reason=${String(event.data.reason ?? "")}`;
        case "run.failed":
          return `  [${index}] run.failed${runTag}${nativeTag} code=${String(event.data.error_code ?? "?")} msg=${previewText(event.data.error_message, 80)}`;
        case "run.interrupted":
          return `  [${index}] run.interrupted${runTag}${nativeTag} reason=${String(event.data.reason ?? "")}`;
        case "run.completed":
          return `  [${index}] run.completed${runTag}${nativeTag}`;
        case "run.started":
          return `  [${index}] run.started${runTag}${nativeTag}${event.data.session_lost ? " session_lost=true" : ""}`;
        default:
          return `  [${index}] ${event.kind}${runTag}${nativeTag}`;
      }
    })
    .join("\n");
}

export class AdapterHarnessWaitError extends Error {
  readonly waitingFor: string;
  readonly reason: string;
  readonly eventSummary: string;

  constructor(params: {
    readonly waitingFor: string;
    readonly reason: string;
    readonly eventSummary: string;
  }) {
    super(
      `AdapterHarness timed out or stopped while waiting for ${params.waitingFor}: ${params.reason}\nEvents seen:\n${params.eventSummary}`,
    );
    this.name = "AdapterHarnessWaitError";
    this.waitingFor = params.waitingFor;
    this.reason = params.reason;
    this.eventSummary = params.eventSummary;
  }
}

export class AdapterHarnessInvariantError extends Error {
  readonly violations: ReadonlyArray<string>;
  readonly eventSummary: string;

  constructor(params: {
    readonly violations: ReadonlyArray<string>;
    readonly eventSummary: string;
  }) {
    super(
      `Driver canonical contract violations:\n- ${params.violations.join("\n- ")}\nEvents seen:\n${params.eventSummary}`,
    );
    this.name = "AdapterHarnessInvariantError";
    this.violations = params.violations;
    this.eventSummary = params.eventSummary;
  }
}

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly label?: string;
}

export interface InvariantCheckOptions {
  readonly runId?: string;
  readonly allowUnsettled?: boolean;
  readonly extraSecrets?: ReadonlyArray<string>;
}

export interface DriverHarnessOptions {
  readonly defaultCwd?: string;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly defaultTimeoutMs?: number;
  readonly autoAssertOnTerminal?: boolean;
}

export interface SessionManagerHarnessOptions extends DriverHarnessOptions {
  readonly driver: HarnessDriver;
  readonly extraDrivers?: ReadonlyArray<HarnessDriver>;
  readonly workspaceRoot: string;
  readonly environmentId?: string;
  readonly stateDir?: string;
  readonly allowInsecureHttp?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly deltaFlushMs?: number;
}

export interface AdapterHarnessStartTurnInput {
  readonly runId?: string;
  readonly threadId?: string;
  readonly nativeThreadId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly runtimeMode?: AgentRuntimeMode;
  readonly interactionMode?: AgentInteractionMode;
  readonly cwd?: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<TurnAttachment>;
  readonly handoff?: ContextHandoff;
  readonly mcp?: TurnMcpConfig;
  readonly scopedRunToken?: string;
  readonly apiBaseUrl?: string;
  readonly mcpUrl?: string;
  readonly knownSecrets?: ReadonlyArray<string>;
}

export interface TurnHandle {
  readonly runId: string;
  readonly threadId: string;
  readonly initialNativeThreadId: string | undefined;
  readonly initialNativeTurnId: string | undefined;
  nativeThreadId(): string | undefined;
  nativeTurnId(): string | undefined;
  events(): ReadonlyArray<RunnerEventPayload>;
  eventsOf<K extends RunnerEventKind>(kind: K): ReadonlyArray<RunnerEventOf<K>>;
  assistantText(): string;
  reasoningText(): string;
  items(): ReadonlyArray<RunnerEventOf<"item.upsert">>;
  openedRequests(): ReadonlyArray<RunnerEventOf<"request.opened">>;
  expiredRequests(): ReadonlyArray<RunnerEventOf<"request.expired">>;
  waitForStarted(options?: WaitOptions): Promise<RunnerEventOf<"run.started">>;
  waitForEvent(
    predicate: (event: RunnerEventPayload) => boolean,
    options?: WaitOptions,
  ): Promise<RunnerEventPayload>;
  waitForEventOf<K extends RunnerEventKind>(
    kind: K,
    predicate?: (event: RunnerEventOf<K>) => boolean,
    options?: WaitOptions,
  ): Promise<RunnerEventOf<K>>;
  waitForRequest(
    predicate?: (event: RunnerEventOf<"request.opened">) => boolean,
    options?: WaitOptions,
  ): Promise<RunnerEventOf<"request.opened">>;
  waitForTerminal(
    options?: WaitOptions & { readonly assertInvariants?: boolean },
  ): Promise<TerminalRunnerEvent>;
  steer(message: string): Promise<void>;
  interrupt(reason?: string): Promise<void>;
  respondRequest(input: {
    readonly nativeRequestId: string;
    readonly requestId?: string;
    readonly status: AgentRuntimeRequestResolutionStatus;
    readonly response: Record<string, unknown>;
  }): Promise<void>;
  assertInvariants(options?: Omit<InvariantCheckOptions, "runId">): void;
}

interface PendingWaiter {
  readonly label: string;
  readonly predicate: (event: RunnerEventPayload) => boolean;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (event: RunnerEventPayload) => void;
  readonly reject: (err: AdapterHarnessWaitError) => void;
}

/**
 * Shared test harness wrapping a `HarnessDriver` (or `SessionManager` + driver)
 * with typed event capture, deterministic reactive wait helpers, and automatic
 * canonical contract invariant assertions.
 */
export class AdapterHarness {
  readonly driver: HarnessDriver;
  readonly driverKind: AgentDriverKind;
  readonly capabilities: DriverCapabilities;
  readonly sessionManager: SessionManager | undefined;
  readonly defaultCwd: string;

  private readonly defaultTimeoutMs: number;
  private readonly autoAssertOnTerminal: boolean;
  private readonly configuredSessionCwd: string | undefined;
  private readonly recorded: RunnerEventPayload[] = [];
  private readonly recordedRunless: RunnerEventPayload[] = [];
  private readonly waiters = new Set<PendingWaiter>();
  private readonly startedRunIds = new Set<string>();
  private readonly rejectedStartRunIds = new Set<string>();
  private readonly openedRequestKinds = new Map<string, string>();
  private readonly resolvedRequestKeys = new Set<string>();
  private readonly resolvedAtTerminalByRun = new Map<string, ReadonlySet<string>>();
  private readonly expiredRequestKeys = new Set<string>();
  private readonly trackedSecrets = new Set<string>();
  private runSeq = 0;
  private threadSeq = 0;
  private frameSeq = 0;
  private isShutDown = false;

  private constructor(params: {
    readonly driver: HarnessDriver;
    readonly sessionManager?: SessionManager;
    readonly defaultCwd: string;
    readonly configuredSessionCwd?: string;
    readonly defaultTimeoutMs: number;
    readonly autoAssertOnTerminal: boolean;
    readonly knownSecrets?: ReadonlyArray<string>;
  }) {
    this.driver = params.driver;
    this.driverKind = params.driver.driverKind;
    this.capabilities = params.driver.capabilities;
    this.sessionManager = params.sessionManager;
    this.defaultCwd = params.defaultCwd;
    this.configuredSessionCwd = params.configuredSessionCwd;
    this.defaultTimeoutMs = params.defaultTimeoutMs;
    this.autoAssertOnTerminal = params.autoAssertOnTerminal;

    if (params.knownSecrets) {
      for (const secret of params.knownSecrets) {
        this.registerSecret(secret);
      }
    }
  }

  static forDriver(driver: HarnessDriver, options: DriverHarnessOptions = {}): AdapterHarness {
    const harness = new AdapterHarness({
      driver,
      defaultCwd: options.defaultCwd ?? process.cwd(),
      defaultTimeoutMs: options.defaultTimeoutMs ?? 8_000,
      autoAssertOnTerminal: options.autoAssertOnTerminal ?? true,
      ...(options.knownSecrets ? { knownSecrets: options.knownSecrets } : {}),
    });
    driver.setEventListener((event) => harness.recordEvent(event, true));
    return harness;
  }

  static forSessionManager(options: SessionManagerHarnessOptions): AdapterHarness {
    let harnessRef: AdapterHarness | undefined;
    const sink: RunnerEventSink = {
      sendRunEvent: (payload) => {
        harnessRef?.recordEvent(payload, true);
      },
      sendRunlessEvent: (payload) => {
        harnessRef?.recordEvent(payload, false);
      },
    };
    const drivers: HarnessDriver[] = [options.driver, ...(options.extraDrivers ?? [])];
    const sessionManager = new SessionManager({
      environmentId: options.environmentId ?? "env_adapter_harness",
      workspaceRoot: options.workspaceRoot,
      ...(options.stateDir ? { stateDir: options.stateDir } : {}),
      ...(options.allowInsecureHttp !== undefined
        ? { allowInsecureHttp: options.allowInsecureHttp }
        : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      deltaFlushMs: options.deltaFlushMs ?? 10,
      drivers,
      sink,
    });
    const harness = new AdapterHarness({
      driver: options.driver,
      sessionManager,
      defaultCwd: options.defaultCwd ?? options.workspaceRoot,
      ...(options.defaultCwd !== undefined ? { configuredSessionCwd: options.defaultCwd } : {}),
      defaultTimeoutMs: options.defaultTimeoutMs ?? 8_000,
      autoAssertOnTerminal: options.autoAssertOnTerminal ?? true,
      ...(options.knownSecrets ? { knownSecrets: options.knownSecrets } : {}),
    });
    harnessRef = harness;
    return harness;
  }

  registerSecret(secret: string | undefined): void {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      this.trackedSecrets.add(trimmed);
    }
  }

  async probe(): Promise<ProviderSnapshot> {
    return this.driver.probe();
  }

  async probeViaSessionManager(): Promise<ReadonlyArray<AgentProviderInstance>> {
    if (!this.sessionManager) {
      throw new Error("AdapterHarness was not created with a SessionManager");
    }
    return this.sessionManager.probeProviders([this.driverKind]);
  }

  async ensureSession(): Promise<void> {
    await this.driver.ensureSession();
  }

  async startTurn(input: AdapterHarnessStartTurnInput): Promise<TurnHandle> {
    const runId = input.runId ?? `run_${this.driverKind}_${++this.runSeq}`;
    const threadId = input.threadId ?? `thread_${this.driverKind}_${++this.threadSeq}`;
    const runtimeMode = input.runtimeMode ?? "approval-required";
    const interactionMode = input.interactionMode ?? "default";
    const cwd = input.cwd ?? this.defaultCwd;

    if (input.scopedRunToken) {
      this.registerSecret(input.scopedRunToken);
    }
    if (input.mcp?.bearerToken) {
      this.registerSecret(input.mcp.bearerToken);
    }
    if (input.knownSecrets) {
      for (const secret of input.knownSecrets) {
        this.registerSecret(secret);
      }
    }

    if (this.sessionManager) {
      const sessionCwd = input.cwd ?? this.configuredSessionCwd;
      this.startedRunIds.add(runId);
      await this.sessionManager.handleServerFrame({
        id: `frame_${++this.frameSeq}`,
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: runId,
          thread_id: threadId,
          driver_kind: this.driverKind,
          ...(input.nativeThreadId ? { native_thread_id: input.nativeThreadId } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {}),
          runtime_mode: runtimeMode,
          interaction_mode: interactionMode,
          ...(sessionCwd ? { cwd: sessionCwd } : {}),
          prompt: input.prompt,
          ...(input.attachments ? { attachments: input.attachments } : {}),
          ...(input.handoff ? { handoff: input.handoff } : {}),
          ...(input.scopedRunToken ? { scoped_run_token: input.scopedRunToken } : {}),
          ...(input.apiBaseUrl ? { api_base_url: input.apiBaseUrl } : {}),
          ...(input.mcpUrl ? { mcp_url: input.mcpUrl } : {}),
        },
      });
      return this.makeTurnHandle(runId, threadId, input.nativeThreadId, undefined);
    }

    const startParams: StartTurnParams = {
      runId,
      threadId,
      ...(input.nativeThreadId ? { nativeThreadId: input.nativeThreadId } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      runtimeMode,
      interactionMode,
      cwd,
      prompt: input.prompt,
      ...(input.attachments ? { attachments: input.attachments } : {}),
      ...(input.handoff ? { handoff: input.handoff } : {}),
      ...(input.mcp ? { mcp: input.mcp } : {}),
    };

    try {
      const started = await this.driver.startTurn(startParams);
      this.startedRunIds.add(runId);
      return this.makeTurnHandle(
        runId,
        threadId,
        started.nativeThreadId,
        started.nativeTurnId,
      );
    } catch (err) {
      this.rejectedStartRunIds.add(runId);
      throw err;
    }
  }

  async runTurn(
    input: AdapterHarnessStartTurnInput,
    options?: WaitOptions,
  ): Promise<{ readonly turn: TurnHandle; readonly terminal: TerminalRunnerEvent }> {
    const turn = await this.startTurn(input);
    const terminal = await turn.waitForTerminal(options);
    return { turn, terminal };
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    if (this.sessionManager) {
      await this.sessionManager.handleServerFrame({
        id: `frame_${++this.frameSeq}`,
        type: "server.steer_turn",
        ts: Date.now(),
        payload: {
          run_id: params.runId,
          thread_id: params.threadId,
          message: params.message,
        },
      });
      return;
    }
    await this.driver.steerTurn(params);
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    if (this.sessionManager) {
      await this.sessionManager.handleServerFrame({
        id: `frame_${++this.frameSeq}`,
        type: "server.interrupt_turn",
        ts: Date.now(),
        payload: {
          run_id: params.runId,
          thread_id: params.threadId,
          ...(params.reason ? { reason: params.reason } : {}),
        },
      });
      return;
    }
    await this.driver.interruptTurn(params);
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    const key = requestKey(params.runId, params.nativeRequestId);
    const wasOpenedBeforeRespond = this.openedRequestKinds.has(key);
    if (this.sessionManager) {
      await this.sessionManager.handleServerFrame({
        id: `frame_${++this.frameSeq}`,
        type: "server.respond_request",
        ts: Date.now(),
        payload: {
          request_id: params.requestId,
          run_id: params.runId,
          thread_id: params.threadId,
          native_request_id: params.nativeRequestId,
          status: params.status,
          response: params.response,
        },
      });
    } else {
      await this.driver.respondRequest(params);
    }
    this.markRequestResolved(params, wasOpenedBeforeRespond);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    if (this.sessionManager) {
      await this.sessionManager.handleServerFrame({
        id: `frame_${++this.frameSeq}`,
        type: "server.unload_thread",
        ts: Date.now(),
        payload: {
          thread_id: params.threadId,
          driver_kind: this.driverKind,
          ...(params.nativeThreadId ? { native_thread_id: params.nativeThreadId } : {}),
        },
      });
      return;
    }
    await this.driver.unloadThread(params);
  }

  async shutdown(): Promise<void> {
    if (this.isShutDown) {
      return;
    }
    this.isShutDown = true;

    const pending = [...this.waiters];
    this.waiters.clear();
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new AdapterHarnessWaitError({
          waitingFor: waiter.label,
          reason: "harness shut down before matching event arrived",
          eventSummary: this.formatEventLog(),
        }),
      );
    }

    if (this.sessionManager) {
      await this.sessionManager.shutdown();
    } else {
      await this.driver.shutdown();
    }
  }

  events(runId?: string): ReadonlyArray<RunnerEventPayload> {
    if (runId === undefined) {
      return this.recorded.slice();
    }
    return this.recorded.filter((ev) => ev.run_id === runId);
  }

  runlessEvents(): ReadonlyArray<RunnerEventPayload> {
    return this.recordedRunless.slice();
  }

  eventsOf<K extends RunnerEventKind>(kind: K, runId?: string): ReadonlyArray<RunnerEventOf<K>> {
    return this.recorded.filter(
      (ev): ev is RunnerEventOf<K> =>
        ev.kind === kind && (runId === undefined || ev.run_id === runId),
    );
  }

  assistantText(runId?: string): string {
    const streamed = this.eventsOf("text.delta", runId)
      .map((ev) => (typeof ev.data.delta === "string" ? ev.data.delta : ""))
      .join("");
    if (streamed.length > 0) {
      return streamed;
    }
    const completed = this.eventsOf("run.completed", runId);
    const last = completed[completed.length - 1];
    return typeof last?.data.final_text === "string" ? last.data.final_text : "";
  }

  reasoningText(runId?: string): string {
    return this.eventsOf("reasoning.delta", runId)
      .map((ev) => (typeof ev.data.delta === "string" ? ev.data.delta : ""))
      .join("");
  }

  terminals(runId?: string): ReadonlyArray<TerminalRunnerEvent> {
    return this.recorded.filter(
      (ev): ev is TerminalRunnerEvent =>
        isTerminalRunnerEvent(ev) && (runId === undefined || ev.run_id === runId),
    );
  }

  waitForEvent(
    predicate: (event: RunnerEventPayload) => boolean,
    options: WaitOptions = {},
  ): Promise<RunnerEventPayload> {
    const label = options.label ?? "matching event";
    const existing = this.recorded.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    if (this.isShutDown) {
      return Promise.reject(
        new AdapterHarnessWaitError({
          waitingFor: label,
          reason: "harness is already shut down",
          eventSummary: this.formatEventLog(),
        }),
      );
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<RunnerEventPayload>((resolve, reject) => {
      const waiter: PendingWaiter = {
        label,
        predicate,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(
            new AdapterHarnessWaitError({
              waitingFor: label,
              reason: `timed out after ${timeoutMs}ms`,
              eventSummary: this.formatEventLog(),
            }),
          );
        }, timeoutMs),
        resolve,
        reject,
      };
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
  }

  waitForEventOf<K extends RunnerEventKind>(
    kind: K,
    predicate?: (event: RunnerEventOf<K>) => boolean,
    options: WaitOptions = {},
  ): Promise<RunnerEventOf<K>> {
    return this.waitForEvent(
      (event): event is RunnerEventOf<K> =>
        event.kind === kind && (predicate === undefined || predicate(event as RunnerEventOf<K>)),
      {
        ...options,
        label: options.label ?? kind,
      },
    ) as Promise<RunnerEventOf<K>>;
  }

  waitForRequest(
    runId: string,
    predicate?: (event: RunnerEventOf<"request.opened">) => boolean,
    options: WaitOptions = {},
  ): Promise<RunnerEventOf<"request.opened">> {
    return this.waitForEventOf(
      "request.opened",
      (event) => {
        if (event.run_id !== runId) {
          return false;
        }
        const nativeReqId = extractNativeRequestId(event);
        if (nativeReqId) {
          const key = requestKey(runId, nativeReqId);
          if (this.resolvedRequestKeys.has(key) || this.expiredRequestKeys.has(key)) {
            return false;
          }
        }
        return predicate === undefined || predicate(event);
      },
      {
        ...options,
        label: options.label ?? `pending request.opened (run=${runId})`,
      },
    );
  }

  async waitForTerminal(
    runId: string,
    options: WaitOptions & { readonly assertInvariants?: boolean } = {},
  ): Promise<TerminalRunnerEvent> {
    const terminal = (await this.waitForEvent(
      (event) => event.run_id === runId && isTerminalRunnerEvent(event),
      {
        ...options,
        label: options.label ?? `terminal event (run=${runId})`,
      },
    )) as TerminalRunnerEvent;

    const shouldAssert = options.assertInvariants ?? this.autoAssertOnTerminal;
    if (shouldAssert) {
      this.assertCanonicalInvariants({ runId });
    }
    return terminal;
  }

  /**
   * Asserts canonical RunnerEventPayload contract invariants across all tracked
   * runs (or a specific `runId`):
   * 1. Exactly one terminal event (`run.completed` | `run.interrupted` | `run.failed`) per run.
   * 2. No `text.delta`, `reasoning.delta`, `reasoning.done`, `item.upsert`, or `request.opened`
   *    emitted after a terminal event.
   * 3. Every `request.opened` is either resolved via `respondRequest` or expired via
   *    `request.expired` before/at terminal settlement.
   * 4. `run.started` precedes deltas/items/requests when emitted (and is emitted at most once).
   * 5. Secrets registered in `knownSecrets` / scoped run token never appear unredacted in emitted events.
   */
  assertCanonicalInvariants(options: InvariantCheckOptions = {}): void {
    const violations: string[] = [];
    const targetRunId = options.runId;

    // Collect every runId to validate
    const runIds = new Set<string>();
    if (targetRunId !== undefined) {
      runIds.add(targetRunId);
    } else {
      for (const id of this.startedRunIds) {
        runIds.add(id);
      }
      for (const ev of this.recorded) {
        if (ev.run_id) {
          runIds.add(ev.run_id);
        }
      }
    }

    for (const runId of runIds) {
      const runEvents = this.recorded.filter((ev) => ev.run_id === runId);

      // Invariant 1: Exactly one terminal event per run
      const terminalIndices: number[] = [];
      for (let i = 0; i < runEvents.length; i += 1) {
        const ev = runEvents[i]!;
        if (isTerminalRunnerEvent(ev)) {
          terminalIndices.push(i);
        }
      }

      if (terminalIndices.length > 1) {
        const kinds = terminalIndices.map((idx) => runEvents[idx]!.kind).join(", ");
        violations.push(
          `run "${runId}" emitted ${terminalIndices.length} terminal events (${kinds}); expected exactly 1`,
        );
      } else if (terminalIndices.length === 0 && !options.allowUnsettled) {
        // Direct driver.startTurn() rejection before emitting any events is valid (SessionManager wraps it into run.failed).
        const rejectedCleanlyWithoutEvents =
          this.rejectedStartRunIds.has(runId) && runEvents.length === 0;
        if (!rejectedCleanlyWithoutEvents) {
          violations.push(`run "${runId}" emitted 0 terminal events; expected exactly 1`);
        }
      }

      const firstTerminalIdx = terminalIndices[0] ?? -1;

      // Invariant 2: No deltas / items / opened requests after terminal event
      if (firstTerminalIdx !== -1) {
        for (let i = firstTerminalIdx + 1; i < runEvents.length; i += 1) {
          const ev = runEvents[i]!;
          if (POST_TERMINAL_FORBIDDEN_KINDS.has(ev.kind)) {
            violations.push(
              `run "${runId}" emitted "${ev.kind}" at run-event[${i}] after terminal "${runEvents[firstTerminalIdx]!.kind}" at [${firstTerminalIdx}]`,
            );
          }
          if (ev.kind === "request.expired") {
            violations.push(
              `run "${runId}" emitted "request.expired" (${String(ev.data.native_request_id ?? "?")}) after terminal "${runEvents[firstTerminalIdx]!.kind}"`,
            );
          }
        }
      }

      // Invariant 3: Every opened request is resolved or expired after opening and before/at terminal settlement
      const openedIds = new Set<string>();
      const expiredBeforeTerminalIds = new Set<string>();
      for (let i = 0; i < runEvents.length; i += 1) {
        const ev = runEvents[i]!;
        if (ev.kind === "request.opened") {
          const reqId = extractNativeRequestId(ev);
          if (!reqId) {
            violations.push(
              `run "${runId}" emitted "request.opened" at run-event[${i}] without native_request_id`,
            );
          } else {
            openedIds.add(reqId);
            expiredBeforeTerminalIds.delete(reqId);
          }
        } else if (ev.kind === "request.expired") {
          const reqId = extractNativeRequestId(ev);
          if (reqId && openedIds.has(reqId) && (firstTerminalIdx === -1 || i < firstTerminalIdx)) {
            expiredBeforeTerminalIds.add(reqId);
          }
        }
      }

      if (firstTerminalIdx !== -1) {
        const resolvedBeforeTerminal = this.resolvedAtTerminalByRun.get(runId);
        for (const reqId of openedIds) {
          const key = requestKey(runId, reqId);
          const resolved = resolvedBeforeTerminal?.has(key) ?? false;
          const expired = expiredBeforeTerminalIds.has(reqId);
          if (!resolved && !expired) {
            violations.push(
              `run "${runId}" settled with "${runEvents[firstTerminalIdx]!.kind}" while opened request "${reqId}" was neither resolved nor expired before terminal settlement`,
            );
          }
        }
      }

      // Invariant 4: `run.started` precedes deltas/items/requests when emitted (and at most once)
      const startedIndices: number[] = [];
      for (let i = 0; i < runEvents.length; i += 1) {
        if (runEvents[i]!.kind === "run.started") {
          startedIndices.push(i);
        }
      }
      if (startedIndices.length > 1) {
        violations.push(
          `run "${runId}" emitted ${startedIndices.length} "run.started" events; expected at most 1`,
        );
      }
      if (startedIndices.length > 0) {
        const startIdx = startedIndices[0]!;
        if (firstTerminalIdx !== -1 && startIdx > firstTerminalIdx) {
          violations.push(
            `run "${runId}" emitted "run.started" at [${startIdx}] after terminal "${runEvents[firstTerminalIdx]!.kind}" at [${firstTerminalIdx}]`,
          );
        }
        for (let i = 0; i < startIdx; i += 1) {
          const ev = runEvents[i]!;
          if (MUST_FOLLOW_STARTED_KINDS.has(ev.kind)) {
            violations.push(
              `run "${runId}" emitted "${ev.kind}" at run-event[${i}] before "run.started" at [${startIdx}]`,
            );
          }
        }
      }
    }

    // Invariant 5: Registered secrets / scoped run tokens never appear unredacted in emitted events
    const secrets = this.collectActiveSecrets(options.extraSecrets);
    if (secrets.length > 0) {
      const eventsToInspect =
        targetRunId !== undefined
          ? this.recorded.filter((ev) => ev.run_id === targetRunId)
          : [...this.recorded, ...this.recordedRunless];
      for (let i = 0; i < eventsToInspect.length; i += 1) {
        const ev = eventsToInspect[i]!;
        const strings: string[] = [];
        collectStrings(ev, strings);
        for (const secret of secrets) {
          if (strings.some((str) => str.includes(secret))) {
            const preview = `${secret.slice(0, 3)}…(len=${secret.length})`;
            violations.push(
              `secret ${preview} leaked unredacted in event[${i}] (${ev.kind}${ev.run_id ? `, run=${ev.run_id}` : ""})`,
            );
          }
        }
      }
    }

    if (violations.length > 0) {
      throw new AdapterHarnessInvariantError({
        violations,
        eventSummary: this.formatEventLog(targetRunId),
      });
    }
  }

  formatEventLog(runId?: string): string {
    return formatRunnerEvents(this.events(runId));
  }

  private collectActiveSecrets(extraSecrets?: ReadonlyArray<string>): ReadonlyArray<string> {
    const combined = new Set<string>();
    for (const secret of getKnownSecrets()) {
      if (secret.length >= 4) {
        combined.add(secret);
      }
    }
    for (const secret of this.trackedSecrets) {
      if (secret.length >= 4) {
        combined.add(secret);
      }
    }
    if (extraSecrets) {
      for (const secret of extraSecrets) {
        const trimmed = secret.trim();
        if (trimmed.length >= 4) {
          combined.add(trimmed);
        }
      }
    }
    return [...combined];
  }

  private markRequestResolved(
    params: RespondRequestParams,
    wasOpenedBeforeRespond: boolean,
  ): void {
    const key = requestKey(params.runId, params.nativeRequestId);
    if (!wasOpenedBeforeRespond || !this.openedRequestKinds.has(key)) {
      return;
    }
    this.resolvedRequestKeys.add(key);

    // Respect acceptForSession / acceptAlways auto-approval of already-pending sibling approval requests on the same run
    const decision =
      typeof params.response.decision === "string" ? params.response.decision : undefined;
    if (
      params.status === "approved" &&
      (decision === "acceptForSession" || decision === "acceptAlways")
    ) {
      const prefix = `${params.runId}\u0000`;
      for (const [openKey, kind] of this.openedRequestKinds.entries()) {
        if (openKey.startsWith(prefix) && kind === "approval" && !this.expiredRequestKeys.has(openKey)) {
          this.resolvedRequestKeys.add(openKey);
        }
      }
    }
  }

  private recordEvent(event: RunnerEventPayload, isRunEvent: boolean): void {
    if (isRunEvent) {
      this.recorded.push(event);
    } else {
      this.recordedRunless.push(event);
      if (event.run_id) {
        this.recorded.push(event);
      }
    }

    if (event.run_id) {
      const nativeReqId = extractNativeRequestId(event);
      if (event.kind === "request.opened" && nativeReqId) {
        const key = requestKey(event.run_id, nativeReqId);
        const kind = typeof event.data.kind === "string" ? event.data.kind : "approval";
        this.openedRequestKinds.set(key, kind);
        this.resolvedRequestKeys.delete(key);
        this.expiredRequestKeys.delete(key);
      } else if (event.kind === "request.expired" && nativeReqId) {
        const key = requestKey(event.run_id, nativeReqId);
        if (this.openedRequestKinds.has(key)) {
          this.expiredRequestKeys.add(key);
        }
      } else if (
        isTerminalRunnerEvent(event) &&
        !this.resolvedAtTerminalByRun.has(event.run_id)
      ) {
        const prefix = `${event.run_id}\u0000`;
        const snapshot = new Set<string>();
        for (const key of this.resolvedRequestKeys) {
          if (key.startsWith(prefix)) {
            snapshot.add(key);
          }
        }
        this.resolvedAtTerminalByRun.set(event.run_id, snapshot);
      }
    }

    if (this.waiters.size > 0) {
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(event)) {
          this.waiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(event);
        }
      }
    }
  }

  private makeTurnHandle(
    runId: string,
    threadId: string,
    initialNativeThreadId: string | undefined,
    initialNativeTurnId: string | undefined,
  ): TurnHandle {
    return {
      runId,
      threadId,
      initialNativeThreadId,
      initialNativeTurnId,
      nativeThreadId: () => {
        const runEvents = this.events(runId);
        for (let i = runEvents.length - 1; i >= 0; i -= 1) {
          const id = runEvents[i]?.native_thread_id;
          if (id) return id;
        }
        return initialNativeThreadId;
      },
      nativeTurnId: () => {
        const runEvents = this.events(runId);
        for (let i = runEvents.length - 1; i >= 0; i -= 1) {
          const id = runEvents[i]?.native_turn_id;
          if (id) return id;
        }
        return initialNativeTurnId;
      },
      events: () => this.events(runId),
      eventsOf: (kind) => this.eventsOf(kind, runId),
      assistantText: () => this.assistantText(runId),
      reasoningText: () => this.reasoningText(runId),
      items: () => this.eventsOf("item.upsert", runId),
      openedRequests: () => this.eventsOf("request.opened", runId),
      expiredRequests: () => this.eventsOf("request.expired", runId),
      waitForStarted: (options) =>
        this.waitForEventOf("run.started", (ev) => ev.run_id === runId, {
          ...options,
          label: options?.label ?? `run.started (run=${runId})`,
        }),
      waitForEvent: (predicate, options) =>
        this.waitForEvent((ev) => ev.run_id === runId && predicate(ev), {
          ...options,
          label: options?.label ?? `event (run=${runId})`,
        }),
      waitForEventOf: (kind, predicate, options) =>
        this.waitForEventOf(
          kind,
          (ev) => ev.run_id === runId && (predicate === undefined || predicate(ev)),
          {
            ...options,
            label: options?.label ?? `${kind} (run=${runId})`,
          },
        ),
      waitForRequest: (predicate, options) => this.waitForRequest(runId, predicate, options),
      waitForTerminal: (options) => this.waitForTerminal(runId, options),
      steer: (message) => this.steerTurn({ runId, threadId, message }),
      interrupt: (reason) =>
        this.interruptTurn({
          runId,
          threadId,
          ...(reason ? { reason } : {}),
        }),
      respondRequest: (input) =>
        this.respondRequest({
          requestId: input.requestId ?? input.nativeRequestId,
          runId,
          threadId,
          nativeRequestId: input.nativeRequestId,
          status: input.status,
          response: input.response,
        }),
      assertInvariants: (options) =>
        this.assertCanonicalInvariants({
          ...options,
          runId,
        }),
    };
  }
}
