export type DeltaEventKind = "text.delta" | "reasoning.delta";

export interface CoalescedDelta {
  readonly runId: string;
  readonly threadId: string;
  readonly kind: DeltaEventKind;
  readonly nativeThreadId?: string;
  readonly nativeTurnId?: string;
  readonly nativeItemId?: string;
  readonly delta: string;
}

export interface DeltaCoalescerOptions {
  readonly flushIntervalMs: number;
  readonly onFlush: (entry: CoalescedDelta) => void;
}

interface MutableBufferEntry {
  readonly runId: string;
  readonly threadId: string;
  readonly kind: DeltaEventKind;
  nativeThreadId?: string;
  nativeTurnId?: string;
  readonly nativeItemId?: string;
  delta: string;
}

function bufferKey(runId: string, kind: DeltaEventKind, nativeItemId?: string): string {
  return `${runId}\u0000${kind}\u0000${nativeItemId ?? ""}`;
}

export class DeltaCoalescer {
  private readonly flushIntervalMs: number;
  private readonly onFlush: (entry: CoalescedDelta) => void;
  private readonly buffers = new Map<string, MutableBufferEntry>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(options: DeltaCoalescerOptions) {
    this.flushIntervalMs = Math.max(1, options.flushIntervalMs);
    this.onFlush = options.onFlush;
  }

  append(entry: CoalescedDelta): void {
    if (this.closed || entry.delta.length === 0) {
      return;
    }

    const key = bufferKey(entry.runId, entry.kind, entry.nativeItemId);
    const existing = this.buffers.get(key);
    if (existing) {
      existing.delta += entry.delta;
      if (entry.nativeThreadId) existing.nativeThreadId = entry.nativeThreadId;
      if (entry.nativeTurnId) existing.nativeTurnId = entry.nativeTurnId;
    } else {
      this.buffers.set(key, {
        runId: entry.runId,
        threadId: entry.threadId,
        kind: entry.kind,
        ...(entry.nativeThreadId ? { nativeThreadId: entry.nativeThreadId } : {}),
        ...(entry.nativeTurnId ? { nativeTurnId: entry.nativeTurnId } : {}),
        ...(entry.nativeItemId ? { nativeItemId: entry.nativeItemId } : {}),
        delta: entry.delta,
      });
    }

    this.scheduleFlush();
  }

  flushRun(runId: string): void {
    const toEmit: CoalescedDelta[] = [];
    for (const [key, entry] of this.buffers) {
      if (entry.runId === runId) {
        toEmit.push(this.toImmutable(entry));
        this.buffers.delete(key);
      }
    }
    if (this.buffers.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const item of toEmit) {
      this.onFlush(item);
    }
  }

  flushAll(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.buffers.size === 0) {
      return;
    }
    const toEmit: CoalescedDelta[] = [];
    for (const entry of this.buffers.values()) {
      toEmit.push(this.toImmutable(entry));
    }
    this.buffers.clear();
    for (const item of toEmit) {
      this.onFlush(item);
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.buffers.clear();
  }

  private scheduleFlush(): void {
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flushAll();
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  private toImmutable(entry: MutableBufferEntry): CoalescedDelta {
    return {
      runId: entry.runId,
      threadId: entry.threadId,
      kind: entry.kind,
      ...(entry.nativeThreadId ? { nativeThreadId: entry.nativeThreadId } : {}),
      ...(entry.nativeTurnId ? { nativeTurnId: entry.nativeTurnId } : {}),
      ...(entry.nativeItemId ? { nativeItemId: entry.nativeItemId } : {}),
      delta: entry.delta,
    };
  }
}
