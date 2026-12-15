// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import type { ProviderSnapshot } from "../../core/driver.js";
import type { AgentProviderModel } from "../../protocol/types.js";

// Cache only successful authenticated probes so sign-in changes remain visible.
export const PROBE_SUCCESS_TTL_MS = 15 * 60 * 1_000;
export const PROBE_PROVISIONAL_TTL_MS = 30 * 1_000;
// An agent that always reports <= 1 model backs off exponentially up to 5 minutes (T3 Code commit 1dde99c27c).
export const PROBE_PROVISIONAL_MAX_TTL_MS = 5 * 60 * 1_000;

export function hasProvisionalModelCatalog(models: ReadonlyArray<AgentProviderModel>): boolean {
  return models.length <= 1;
}

export function acpRegistryProbeTtlMs(
  models: ReadonlyArray<AgentProviderModel>,
  provisionalProbes = 0,
): number {
  if (!hasProvisionalModelCatalog(models)) {
    return PROBE_SUCCESS_TTL_MS;
  }
  const streak = Math.max(1, provisionalProbes);
  return Math.min(
    PROBE_PROVISIONAL_TTL_MS * 2 ** Math.min(streak - 1, 10),
    PROBE_PROVISIONAL_MAX_TTL_MS,
  );
}

export interface AcpRegistryProbeCacheEntry {
  readonly snapshot: ProviderSnapshot;
  readonly launchIdentity: string;
  readonly expiresAt: number;
  readonly provisionalProbes: number;
}

export class AcpRegistryProbeCache {
  private readonly entries = new Map<string, AcpRegistryProbeCacheEntry>();
  private readonly agentGenerations = new Map<string, number>();
  private nextGeneration = 1;
  private globalMinGeneration = 0;

  getGeneration(agentId: string): number {
    return Math.max(this.globalMinGeneration, this.agentGenerations.get(agentId) ?? 0);
  }

  get(
    agentId: string,
    launchIdentity: string,
    now: number = Date.now(),
  ): AcpRegistryProbeCacheEntry | undefined {
    const existing = this.entries.get(agentId);
    if (!existing) return undefined;
    if (existing.launchIdentity !== launchIdentity) {
      return undefined;
    }
    if (now >= existing.expiresAt) {
      return undefined;
    }
    return existing;
  }

  getPrevious(agentId: string): AcpRegistryProbeCacheEntry | undefined {
    return this.entries.get(agentId);
  }

  recordSuccess(input: {
    readonly agentId: string;
    readonly launchIdentity: string;
    readonly snapshot: ProviderSnapshot;
    readonly now?: number;
    readonly expectedGeneration?: number;
  }): AcpRegistryProbeCacheEntry | undefined {
    if (
      input.expectedGeneration !== undefined &&
      this.getGeneration(input.agentId) !== input.expectedGeneration
    ) {
      return undefined;
    }
    if (input.snapshot.status !== "ready" || input.snapshot.authStatus !== "authenticated") {
      this.invalidate(input.agentId);
      return undefined;
    }
    const now = input.now ?? Date.now();
    const prev = this.entries.get(input.agentId);
    const sameRuntime =
      prev !== undefined &&
      prev.launchIdentity === input.launchIdentity &&
      prev.snapshot.version === input.snapshot.version;
    const provisionalProbes = hasProvisionalModelCatalog(input.snapshot.models)
      ? (sameRuntime ? prev.provisionalProbes : 0) + 1
      : 0;
    const ttlMs = acpRegistryProbeTtlMs(input.snapshot.models, provisionalProbes);
    const entry: AcpRegistryProbeCacheEntry = {
      snapshot: input.snapshot,
      launchIdentity: input.launchIdentity,
      expiresAt: now + ttlMs,
      provisionalProbes,
    };
    this.entries.set(input.agentId, entry);
    return entry;
  }

  invalidate(agentId?: string): void {
    const gen = this.nextGeneration++;
    if (agentId !== undefined) {
      this.entries.delete(agentId);
      this.agentGenerations.set(agentId, gen);
    } else {
      this.entries.clear();
      this.globalMinGeneration = gen;
    }
  }
}
