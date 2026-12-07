// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

const SOUND_PREF_KEY_PREFIX = 'bm_agent_sidebar_sound_v1:';
const SOUND_PREF_CHANGED_EVENT = 'bm:agent-sound-pref-changed';

export function buildAgentSoundPrefKey(userId: string): string {
    return `${SOUND_PREF_KEY_PREFIX}${userId || 'anon'}`;
}

export function loadAgentSoundEnabled(userId: string): boolean {
    if (typeof window === 'undefined' || !window.localStorage) {
        return true;
    }
    try {
        const raw = window.localStorage.getItem(buildAgentSoundPrefKey(userId));
        if (raw === null) {
            return true;
        }
        return raw !== '0' && raw !== 'false';
    } catch {
        return true;
    }
}

export function saveAgentSoundEnabled(userId: string, enabled: boolean): void {
    if (typeof window === 'undefined') {
        return;
    }
    try {
        window.localStorage?.setItem(buildAgentSoundPrefKey(userId), enabled ? '1' : '0');
    } catch {
        // Ignore storage quota or private browsing errors.
    }
    try {
        window.dispatchEvent(new CustomEvent(SOUND_PREF_CHANGED_EVENT, {
            detail: {userId: userId || 'anon', enabled},
        }));
    } catch {
        // Ignore CustomEvent dispatch errors in restricted environments.
    }
}

export function subscribeAgentSoundPreference(
    userId: string,
    onChange: (enabled: boolean) => void,
): () => void {
    if (typeof window === 'undefined') {
        return () => {};
    }
    const targetUser = userId || 'anon';
    const targetKey = buildAgentSoundPrefKey(userId);

    const handleCustomEvent = (event: Event) => {
        const detail = (event as CustomEvent<{userId?: string; enabled?: boolean}>).detail;
        if (!detail || detail.userId === targetUser) {
            onChange(typeof detail?.enabled === 'boolean' ? detail.enabled : loadAgentSoundEnabled(userId));
        }
    };

    const handleStorage = (event: StorageEvent) => {
        if (event.key === targetKey) {
            onChange(loadAgentSoundEnabled(userId));
        }
    };

    window.addEventListener(SOUND_PREF_CHANGED_EVENT, handleCustomEvent);
    window.addEventListener('storage', handleStorage);
    return () => {
        window.removeEventListener(SOUND_PREF_CHANGED_EVENT, handleCustomEvent);
        window.removeEventListener('storage', handleStorage);
    };
}
