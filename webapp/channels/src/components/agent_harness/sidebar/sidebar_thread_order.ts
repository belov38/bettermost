// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentThread, AgentThreadStatus} from '@mattermost/types/agent_harness';

export const DEFAULT_VISIBLE_ACTIVE_THREADS = 5;
const STORAGE_KEY_PREFIX = 'bettermost:agent-thread-order:v1';
const UNREAD_STORAGE_KEY_PREFIX = 'bettermost:agent-thread-unread:v1';

type StoredThreadOrderPayload = {
    v: 1;
    order: string[];
};

type StoredUnreadThreadsPayload = {
    v: 1;
    ids: string[];
};

export function isBusyAgentThreadStatus(status: AgentThreadStatus | undefined): boolean {
    return status === 'running' || status === 'waiting_approval' || status === 'waiting_input';
}

export function buildThreadOrderStorageKey(userId: string, basePath?: string): string {
    const cleanUser = (userId || '').trim();
    if (!cleanUser) {
        return '';
    }
    const cleanBase = (basePath ?? '').trim().replace(/\/+$/, '') || '/';
    return `${STORAGE_KEY_PREFIX}:${cleanBase}:${cleanUser}`;
}

export function buildUnreadThreadsStorageKey(userId: string, basePath?: string): string {
    const cleanUser = (userId || '').trim();
    if (!cleanUser) {
        return '';
    }
    const cleanBase = (basePath ?? '').trim().replace(/\/+$/, '') || '/';
    return `${UNREAD_STORAGE_KEY_PREFIX}:${cleanBase}:${cleanUser}`;
}

export function loadStoredUnreadThreadIds(key: string): Record<string, true> {
    if (!key || typeof window === 'undefined') {
        return {};
    }
    try {
        const raw = window.localStorage.getItem(key);
        if (!raw) {
            return {};
        }
        const parsed = JSON.parse(raw) as Partial<StoredUnreadThreadsPayload> | null;
        if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !Array.isArray(parsed.ids)) {
            return {};
        }
        const map: Record<string, true> = {};
        for (const item of parsed.ids) {
            if (typeof item === 'string' && item.trim().length > 0) {
                map[item] = true;
            }
        }
        return map;
    } catch {
        return {};
    }
}

export function saveStoredUnreadThreadIds(key: string, unreadMap: Record<string, true>): void {
    if (!key || typeof window === 'undefined') {
        return;
    }
    try {
        const ids = Object.keys(unreadMap).filter((id) => unreadMap[id]);
        const payload: StoredUnreadThreadsPayload = {v: 1, ids};
        window.localStorage.setItem(key, JSON.stringify(payload));
    } catch {
        // Ignore storage quota/availability errors for unread indicator persistence.
    }
}

export function loadStoredThreadOrder(key: string): {order: string[]; malformed: boolean} {
    if (!key || typeof window === 'undefined') {
        return {order: [], malformed: false};
    }
    try {
        const raw = window.localStorage.getItem(key);
        if (!raw) {
            return {order: [], malformed: false};
        }
        const parsed = JSON.parse(raw) as Partial<StoredThreadOrderPayload> | null;
        if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !Array.isArray(parsed.order)) {
            return {order: [], malformed: true};
        }
        const seen = new Set<string>();
        const cleaned: string[] = [];
        for (const item of parsed.order) {
            if (typeof item === 'string' && item.trim().length > 0 && !seen.has(item)) {
                seen.add(item);
                cleaned.push(item);
            }
        }
        return {order: cleaned, malformed: false};
    } catch {
        return {order: [], malformed: true};
    }
}

export function saveStoredThreadOrder(key: string, order: string[]): boolean {
    if (!key || typeof window === 'undefined') {
        return true;
    }
    try {
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const id of order) {
            if (typeof id === 'string' && id.trim().length > 0 && !seen.has(id)) {
                seen.add(id);
                deduped.push(id);
            }
        }
        const payload: StoredThreadOrderPayload = {v: 1, order: deduped};
        window.localStorage.setItem(key, JSON.stringify(payload));
        return true;
    } catch {
        return false;
    }
}

/**
 * Merges a user's manual thread order with the current active threads (already sorted by update_at DESC, id DESC).
 * Newly discovered / created / restored active threads not yet in manualOrder are prepended in deterministic recency order,
 * while existing known threads stay pinned to their manual positions across renames, messages, and status updates.
 */
export function applyManualThreadOrder(activeThreads: AgentThread[], manualOrder: string[]): AgentThread[] {
    if (activeThreads.length === 0) {
        return activeThreads;
    }
    if (manualOrder.length === 0) {
        return activeThreads;
    }
    const byId = new Map<string, AgentThread>();
    for (const thread of activeThreads) {
        byId.set(thread.id, thread);
    }
    const manualSet = new Set(manualOrder);
    const prepended: AgentThread[] = [];
    for (const thread of activeThreads) {
        if (!manualSet.has(thread.id)) {
            prepended.push(thread);
        }
    }
    const orderedExisting: AgentThread[] = [];
    const seen = new Set<string>();
    for (const id of manualOrder) {
        const found = byId.get(id);
        if (found && !seen.has(id)) {
            seen.add(id);
            orderedExisting.push(found);
        }
    }
    return [...prepended, ...orderedExisting];
}

export function reconcileManualOrderAfterFullLoad(manualOrder: string[], activeIds: Set<string>): string[] {
    if (manualOrder.length === 0) {
        return manualOrder;
    }
    const pruned = manualOrder.filter((id) => activeIds.has(id));
    return pruned.length === manualOrder.length ? manualOrder : pruned;
}

export function prependThreadIdToOrder(manualOrder: string[], threadId: string): string[] {
    if (!threadId) {
        return manualOrder;
    }
    return [threadId, ...manualOrder.filter((id) => id !== threadId)];
}

export function removeThreadIdFromOrder(manualOrder: string[], threadId: string): string[] {
    if (!threadId || !manualOrder.includes(threadId)) {
        return manualOrder;
    }
    return manualOrder.filter((id) => id !== threadId);
}

/**
 * Computes which active threads are visible in the sidebar:
 * - Always reserves slots for the selected thread and every busy (running / waiting_approval / waiting_input) thread.
 * - When sectionCollapsed is true, renders only those required threads.
 * - When expanded is true, renders all threads.
 * - Otherwise fills remaining slots up to `limit` (5) from the start of orderedActive, preserving underlying order.
 */
export function computeVisibleActiveThreads(
    orderedActive: AgentThread[],
    options: {
        expanded: boolean;
        sectionCollapsed: boolean;
        selectedThreadId: string;
        statusById: Record<string, AgentThreadStatus>;
        unreadThreadIds?: Record<string, true>;
        limit?: number;
    },
): {visible: AgentThread[]; hiddenCount: number; hasOverflow: boolean} {
    const limit = options.limit ?? DEFAULT_VISIBLE_ACTIVE_THREADS;
    if (orderedActive.length === 0) {
        return {visible: [], hiddenCount: 0, hasOverflow: false};
    }

    const isRequired = (thread: AgentThread): boolean => (
        Boolean(options.selectedThreadId && thread.id === options.selectedThreadId) ||
        isBusyAgentThreadStatus(options.statusById[thread.id]) ||
        Boolean(options.unreadThreadIds?.[thread.id])
    );

    if (options.sectionCollapsed) {
        const requiredOnly = orderedActive.filter(isRequired);
        return {
            visible: requiredOnly,
            hiddenCount: orderedActive.length - requiredOnly.length,
            hasOverflow: false,
        };
    }

    // Compute what the collapsed projection would show so we know whether Show more / Show less differs.
    const selectedIds = new Set<string>();
    for (const thread of orderedActive) {
        if (isRequired(thread)) {
            selectedIds.add(thread.id);
        }
    }
    for (const thread of orderedActive) {
        if (selectedIds.size >= limit) {
            break;
        }
        selectedIds.add(thread.id);
    }

    const collapsedVisible = orderedActive.filter((t) => selectedIds.has(t.id));
    const collapsedHiddenCount = orderedActive.length - collapsedVisible.length;

    if (options.expanded) {
        return {
            visible: orderedActive,
            hiddenCount: 0,
            hasOverflow: collapsedHiddenCount > 0,
        };
    }

    return {
        visible: collapsedVisible,
        hiddenCount: collapsedHiddenCount,
        hasOverflow: collapsedHiddenCount > 0,
    };
}

/**
 * Collapsed-list drop algorithm:
 * Reorders `visibleIdsAtLift` from `sourceIndex` to `destinationIndex`, then writes those IDs back
 * into their original slot indices within `fullOrderIds`, leaving hidden items untouched in their slots.
 * Returns null if the gesture is a no-op or any participant disappeared from `fullOrderIds`.
 */
export function reorderVisibleSliceInFullOrder(
    fullOrderIds: string[],
    visibleIdsAtLift: string[],
    sourceIndex: number,
    destinationIndex: number,
): string[] | null {
    if (
        sourceIndex === destinationIndex ||
        sourceIndex < 0 ||
        destinationIndex < 0 ||
        sourceIndex >= visibleIdsAtLift.length ||
        destinationIndex >= visibleIdsAtLift.length
    ) {
        return null;
    }

    const slotIndices: number[] = [];
    for (const id of visibleIdsAtLift) {
        const idx = fullOrderIds.indexOf(id);
        if (idx === -1) {
            return null;
        }
        slotIndices.push(idx);
    }
    slotIndices.sort((a, b) => a - b);

    const reorderedVisible = [...visibleIdsAtLift];
    const [moved] = reorderedVisible.splice(sourceIndex, 1);
    reorderedVisible.splice(destinationIndex, 0, moved);

    const nextFull = [...fullOrderIds];
    for (let i = 0; i < slotIndices.length; i++) {
        nextFull[slotIndices[i]] = reorderedVisible[i];
    }
    return nextFull;
}
