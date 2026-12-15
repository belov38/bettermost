export interface PendingCodexSteer {
  readonly clientId: string;
  readonly message: string;
  readonly runId: string;
  readonly threadId: string;
}

export interface CodexSteerState {
  // Stop can drop a steer after turn/steer acknowledges it; only a recorded userMessage item proves delivery.
  readonly pendingSteers: Map<string, PendingCodexSteer>;
  readonly deliveredSteerIds: Set<string>;
  readonly carriedSteers: ReadonlyArray<PendingCodexSteer>;
  readonly promptClientId?: string;
  carriedSteersRecorded: boolean;
}

export function createCodexSteerState(input?: {
  readonly carriedSteers?: ReadonlyArray<PendingCodexSteer>;
  readonly promptClientId?: string;
}): CodexSteerState {
  const carried = input?.carriedSteers ?? [];
  return {
    pendingSteers: new Map(),
    deliveredSteerIds: new Set(),
    carriedSteers: carried,
    ...(input?.promptClientId ? { promptClientId: input.promptClientId } : {}),
    carriedSteersRecorded: carried.length === 0,
  };
}

/**
 * Matches a Codex `userMessage` item's `clientId` against pending steers or the restart prompt
 * carrying unread steers from a prior interrupted/crashed turn.
 */
export function recordCodexSteers(
  state: CodexSteerState,
  clientId: string | null | undefined,
): ReadonlyArray<PendingCodexSteer> {
  if (!clientId) {
    return [];
  }

  const pending = state.pendingSteers.get(clientId);
  if (pending !== undefined) {
    state.pendingSteers.delete(clientId);
    state.deliveredSteerIds.add(clientId);
    return [pending];
  }

  // Both item/started and item/completed can report the restart prompt; confirm carried steers once.
  if (
    !state.carriedSteersRecorded &&
    state.carriedSteers.length > 0 &&
    state.promptClientId !== undefined &&
    clientId === state.promptClientId
  ) {
    state.carriedSteersRecorded = true;
    for (const steer of state.carriedSteers) {
      state.deliveredSteerIds.add(steer.clientId);
    }
    return [...state.carriedSteers];
  }

  return [];
}

/**
 * Returns all steers that were never confirmed recorded by Codex, preserving delivery order
 * (unconfirmed carried steers first, then pending steers sent during the turn).
 */
export function collectUnreadSteers(state: CodexSteerState): PendingCodexSteer[] {
  const unread: PendingCodexSteer[] = [];
  if (!state.carriedSteersRecorded && state.carriedSteers.length > 0) {
    unread.push(...state.carriedSteers);
  }
  for (const steer of state.pendingSteers.values()) {
    unread.push(steer);
  }
  return unread;
}

/**
 * Prepends unread steers in FIFO order ahead of the new turn's prompt.
 */
export function formatCarriedSteersPrompt(
  carriedSteers: ReadonlyArray<PendingCodexSteer>,
  prompt: string,
): string {
  if (carriedSteers.length === 0) {
    return prompt;
  }
  return [...carriedSteers.map((steer) => steer.message), prompt].join("\n\n");
}
