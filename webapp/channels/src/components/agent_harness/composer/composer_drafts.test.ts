// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    DRAFT_STORAGE_PREFIX,
    buildComposerDraftKey,
    clearComposerDraft,
    clearComposerDraftMemoryCache,
    createDebouncedDraftSaver,
    loadComposerDraft,
    saveComposerDraft,
    setMemoryComposerDraft,
} from './composer_drafts';

describe('components/agent_harness/composer/composer_drafts', () => {
    beforeEach(() => {
        window.localStorage.clear();
        clearComposerDraftMemoryCache();
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        clearComposerDraftMemoryCache();
    });

    test('scopes keys by (userId, basePath, threadKey) and saves/loads/clears per thread', () => {
        const key = buildComposerDraftKey('user_1', 'th_42', 'https://team.example.com/sub');
        expect(key.startsWith(DRAFT_STORAGE_PREFIX)).toBe(true);
        expect(buildComposerDraftKey('user_1', '   ')).toBe('');
        expect(buildComposerDraftKey('', 'th_42')).toBe('');
        expect(buildComposerDraftKey('   ', 'new')).toBe('');

        expect(saveComposerDraft(key, 'Follow up on Q3 budget')).toBe(true);
        expect(loadComposerDraft(key)).toBe('Follow up on Q3 budget');
        expect(loadComposerDraft(buildComposerDraftKey('user_1', 'th_other', 'https://team.example.com/sub'))).toBe('');

        clearComposerDraft(key);
        expect(loadComposerDraft(key)).toBe('');
        expect(window.localStorage.getItem(key)).toBeNull();
    });

    test('isolates drafts between two different users on the same origin and threadKey ("new") and no-ops for empty userId', () => {
        const userAKey = buildComposerDraftKey('user_a', 'new');
        const userBKey = buildComposerDraftKey('user_b', 'new');
        const emptyUserKey = buildComposerDraftKey('', 'new');

        expect(userAKey).not.toBe(userBKey);
        expect(emptyUserKey).toBe('');

        // Empty userId never reads or writes durable or in-memory drafts
        setMemoryComposerDraft(emptyUserKey, 'Should not be stored');
        expect(saveComposerDraft(emptyUserKey, 'Should not be stored')).toBe(false);
        expect(loadComposerDraft(emptyUserKey)).toBe('');
        expect(window.localStorage.length).toBe(0);

        // Unscoped raw threadKey is also rejected
        expect(saveComposerDraft('new', 'Unscoped')).toBe(false);
        expect(loadComposerDraft('new')).toBe('');

        // User A writes both in-memory and durable drafts for 'new'
        setMemoryComposerDraft(userAKey, 'User A secret in-memory draft');
        expect(loadComposerDraft(userAKey)).toBe('User A secret in-memory draft');
        expect(loadComposerDraft(userBKey)).toBe('');

        expect(saveComposerDraft(userAKey, 'User A secret durable draft')).toBe(true);
        expect(loadComposerDraft(userAKey)).toBe('User A secret durable draft');
        expect(loadComposerDraft(userBKey)).toBe('');

        // User B writes their own 'new' draft without affecting User A
        expect(saveComposerDraft(userBKey, 'User B own draft')).toBe(true);
        expect(loadComposerDraft(userAKey)).toBe('User A secret durable draft');
        expect(loadComposerDraft(userBKey)).toBe('User B own draft');

        // Different subpaths on the same origin are also isolated
        const subA = buildComposerDraftKey('user_a', 'new', 'https://example.com/chat-a');
        const subB = buildComposerDraftKey('user_a', 'new', 'https://example.com/chat-b');
        saveComposerDraft(subA, 'Subpath A draft');
        expect(loadComposerDraft(subA)).toBe('Subpath A draft');
        expect(loadComposerDraft(subB)).toBe('');
    });

    test('removes storage key when saving empty text', () => {
        const key = buildComposerDraftKey('user_1', 'th_empty');
        saveComposerDraft(key, 'Initial draft');
        expect(window.localStorage.getItem(key)).not.toBeNull();

        saveComposerDraft(key, '');
        expect(window.localStorage.getItem(key)).toBeNull();
        expect(loadComposerDraft(key)).toBe('');
    });

    test('handles corrupt JSON and QuotaExceededError without throwing', () => {
        const corruptKey = buildComposerDraftKey('user_1', 'th_corrupt');
        const badShapeKey = buildComposerDraftKey('user_1', 'th_badshape');
        const quotaKey = buildComposerDraftKey('user_1', 'th_quota');
        const otherUserQuotaKey = buildComposerDraftKey('user_2', 'th_quota');

        window.localStorage.setItem(corruptKey, '{not valid json');
        expect(loadComposerDraft(corruptKey)).toBe('');

        window.localStorage.setItem(badShapeKey, JSON.stringify({v: 1, text: 123}));
        expect(loadComposerDraft(badShapeKey)).toBe('');

        jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
        });
        expect(saveComposerDraft(quotaKey, 'Very long text')).toBe(false);
        expect(loadComposerDraft(quotaKey)).toBe('Very long text');
        expect(loadComposerDraft(otherUserQuotaKey)).toBe('');
    });

    test('debounces writes, flushes previous thread when switching keys, and clearComposerDraft cancels pending writes', () => {
        const saver = createDebouncedDraftSaver(200);
        const key1 = buildComposerDraftKey('user_1', 'th_1');
        const key2 = buildComposerDraftKey('user_1', 'th_2');

        saver.schedule(key1, 'Draft A');
        saver.schedule(key1, 'Draft AB');
        expect(loadComposerDraft(key1)).toBe('');

        // Switching to a different thread flushes key1 immediately before scheduling key2
        saver.schedule(key2, 'Draft for thread 2');
        expect(loadComposerDraft(key1)).toBe('Draft AB');
        expect(loadComposerDraft(key2)).toBe('');

        jest.advanceTimersByTime(200);
        expect(loadComposerDraft(key2)).toBe('Draft for thread 2');

        // Clearing via clearComposerDraft cancels any pending debounced write even if flush runs later (e.g. unmount)
        saver.schedule(key2, 'About to send');
        clearComposerDraft(key2);
        saver.flush();
        jest.advanceTimersByTime(300);
        expect(loadComposerDraft(key2)).toBe('');
    });
});
