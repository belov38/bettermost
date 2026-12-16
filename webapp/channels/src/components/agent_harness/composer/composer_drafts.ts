// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentDriverKind, AgentReasoningEffort, AgentRuntimeMode} from '@mattermost/types/agent_harness';

export const DRAFT_STORAGE_PREFIX = 'bm_agent_draft:';
export const DEFAULT_DRAFT_DEBOUNCE_MS = 250;

// The first prompt and its execution policy are one atomic record. Never
// restore the prompt against an unrelated default in another tab or account.
export type DraftSettings = {
    providerId: string;
    driver: AgentDriverKind;
    model: string;
    effort: AgentReasoningEffort;
    runtimeMode: AgentRuntimeMode;
};

type Draft = {
    text: string;
    settings?: DraftSettings;
};

type StoredDraftPayload = Draft & {
    v: 1;
    updatedAt: number;
};

type MemoryDraftEntry = Draft & {
    persisted: boolean;
};

const memoryDraftCache = new Map<string, MemoryDraftEntry>();
const pendingSaversByKey = new Map<string, Set<() => void>>();

function registerPendingSaver(scopedKey: string, cancelFn: () => void): void {
    let savers = pendingSaversByKey.get(scopedKey);
    if (!savers) {
        savers = new Set();
        pendingSaversByKey.set(scopedKey, savers);
    }
    savers.add(cancelFn);
}

function unregisterPendingSaver(scopedKey: string, cancelFn: () => void): void {
    const savers = pendingSaversByKey.get(scopedKey);
    if (!savers) {
        return;
    }
    savers.delete(cancelFn);
    if (savers.size === 0) {
        pendingSaversByKey.delete(scopedKey);
    }
}

function cancelPendingSaversForKey(scopedKey: string): void {
    const savers = pendingSaversByKey.get(scopedKey);
    if (!savers) {
        return;
    }
    for (const cancelFn of Array.from(savers)) {
        cancelFn();
    }
}

export function getComposerDraftBasePath(): string {
    if (typeof window === 'undefined') {
        return '';
    }
    const origin = window.location?.origin || '';
    const rawBasename = (window as Window & {basename?: string}).basename || '';
    const cleanBasename = rawBasename.trim().replace(/\/+$/, '');
    return `${origin}${cleanBasename}` || '/';
}

export function buildComposerDraftKey(
    userId: string,
    threadKey: string,
    basePath?: string,
): string {
    const cleanUser = (userId || '').trim();
    const cleanThread = (threadKey || '').trim();
    if (!cleanUser || !cleanThread) {
        return '';
    }
    const rawBase = basePath === undefined ? getComposerDraftBasePath() : basePath;
    const cleanBase = rawBase.trim().replace(/\/+$/, '') || '/';
    return `${DRAFT_STORAGE_PREFIX}${encodeURIComponent(cleanUser)}:${encodeURIComponent(cleanBase)}:${encodeURIComponent(cleanThread)}`;
}

export function isValidScopedDraftKey(scopedKey: string): boolean {
    if (!scopedKey || !scopedKey.startsWith(DRAFT_STORAGE_PREFIX)) {
        return false;
    }
    const rest = scopedKey.slice(DRAFT_STORAGE_PREFIX.length);
    const parts = rest.split(':');
    return parts.length === 3 && parts.every((part) => part.length > 0);
}

export function clearComposerDraftMemoryCache(): void {
    memoryDraftCache.clear();
}

export function setMemoryComposerDraft(scopedKey: string, text: string, settings?: DraftSettings): void {
    if (!isValidScopedDraftKey(scopedKey)) {
        return;
    }
    memoryDraftCache.set(scopedKey, {text, settings, persisted: false});
}

function isDraftSettings(value: Partial<DraftSettings> | undefined): value is DraftSettings {
    return Boolean(value && typeof value.providerId === 'string' && value.providerId &&
        typeof value.driver === 'string' && ['claude', 'codex', 'opencode', 'antigravity', 'acp'].includes(value.driver) &&
        typeof value.model === 'string' && typeof value.effort === 'string' && value.runtimeMode &&
        ['approval-required', 'auto-accept-edits', 'auto', 'full-access'].includes(value.runtimeMode));
}

export function loadComposerDraftState(scopedKey: string): Draft {
    if (!isValidScopedDraftKey(scopedKey)) {
        return {text: ''};
    }
    const mem = memoryDraftCache.get(scopedKey);
    if (mem && !mem.persisted) {
        return mem;
    }
    try {
        const raw = window.localStorage.getItem(scopedKey);
        if (!raw) {
            memoryDraftCache.delete(scopedKey);
            return {text: ''};
        }
        const parsed = JSON.parse(raw) as Partial<StoredDraftPayload> | null;
        if (!parsed || typeof parsed.text !== 'string') {
            return {text: ''};
        }
        return {text: parsed.text, settings: isDraftSettings(parsed.settings) ? parsed.settings : undefined};
    } catch {
        return mem ?? {text: ''};
    }
}

export function loadComposerDraft(scopedKey: string): string {
    return loadComposerDraftState(scopedKey).text;
}

// Only remember the account for the next blank chat. Permission changes and
// model overrides belong to a particular draft, never to future requests.
export function getLastAgent(scopedKey: string): string {
    try {
        return (isValidScopedDraftKey(scopedKey) && window.localStorage.getItem(scopedKey + ':agent')) || '';
    } catch {
        return '';
    }
}

export function rememberAgent(scopedKey: string, id: string): void {
    if (isValidScopedDraftKey(scopedKey)) {
        try {
            window.localStorage.setItem(scopedKey + ':agent', id);
        } catch {
            // Private browsing may disallow preferences.
        }
    }
}

export function saveComposerDraft(scopedKey: string, text: string, settings?: DraftSettings): boolean {
    if (!isValidScopedDraftKey(scopedKey)) {
        return false;
    }
    if (typeof window === 'undefined') {
        if (text) {
            memoryDraftCache.set(scopedKey, {text, settings, persisted: false});
        } else {
            memoryDraftCache.delete(scopedKey);
        }
        return false;
    }
    try {
        if (!text) {
            window.localStorage.removeItem(scopedKey);
            memoryDraftCache.delete(scopedKey);
            return true;
        }
        const payload: StoredDraftPayload = {
            v: 1,
            text,
            settings,
            updatedAt: Date.now(),
        };
        window.localStorage.setItem(scopedKey, JSON.stringify(payload));
        memoryDraftCache.set(scopedKey, {text, settings, persisted: true});
        return true;
    } catch {
        // Ignore QuotaExceededError or restricted storage errors gracefully,
        // keeping the scoped in-memory draft intact for the current session.
        memoryDraftCache.set(scopedKey, {text, settings, persisted: false});
        return false;
    }
}

export function clearComposerDraft(scopedKey: string): void {
    if (!isValidScopedDraftKey(scopedKey)) {
        return;
    }
    cancelPendingSaversForKey(scopedKey);
    memoryDraftCache.delete(scopedKey);
    if (typeof window === 'undefined') {
        return;
    }
    try {
        window.localStorage.removeItem(scopedKey);
    } catch {
        // Ignore storage availability errors.
    }
}

export type DebouncedDraftSaver = {
    schedule: (scopedKey: string, text: string, settings?: DraftSettings) => void;
    flush: () => void;
    cancel: () => void;
    clear: (scopedKey: string) => void;
};

export function createDebouncedDraftSaver(delayMs: number = DEFAULT_DRAFT_DEBOUNCE_MS): DebouncedDraftSaver {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pending: (Draft & {scopedKey: string}) | null = null;

    const cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (pending) {
            unregisterPendingSaver(pending.scopedKey, cancel);
            pending = null;
        }
    };

    const flush = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (pending) {
            const toWrite = pending;
            unregisterPendingSaver(toWrite.scopedKey, cancel);
            pending = null;
            saveComposerDraft(toWrite.scopedKey, toWrite.text, toWrite.settings);
        }
    };

    const schedule = (scopedKey: string, text: string, settings?: DraftSettings) => {
        if (!isValidScopedDraftKey(scopedKey)) {
            return;
        }
        if (pending && pending.scopedKey !== scopedKey) {
            flush();
        }
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (pending) {
            unregisterPendingSaver(pending.scopedKey, cancel);
        }
        pending = {scopedKey, text, settings};
        registerPendingSaver(scopedKey, cancel);
        timer = setTimeout(() => {
            flush();
        }, delayMs);
    };

    const clear = (scopedKey: string) => {
        if (pending && pending.scopedKey === scopedKey) {
            cancel();
        }
        clearComposerDraft(scopedKey);
    };

    return {schedule, flush, cancel, clear};
}
