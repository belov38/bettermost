// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentThread, AgentThreadStatus} from '@mattermost/types/agent_harness';

import {
    applyManualThreadOrder,
    buildThreadOrderStorageKey,
    computeVisibleActiveThreads,
    loadStoredThreadOrder,
    prependThreadIdToOrder,
    reconcileManualOrderAfterFullLoad,
    removeThreadIdFromOrder,
    reorderVisibleSliceInFullOrder,
    saveStoredThreadOrder,
} from './sidebar_thread_order';

function makeThreads(ids: string[]): AgentThread[] {
    return ids.map((id, idx) => ({
        id,
        owner_user_id: 'u1',
        environment_id: 'env_1',
        channel_id: 'ch_dm',
        root_post_id: `rp_${id}`,
        bot_user_id: 'bot_1',
        title: `Thread ${id}`,
        title_source: 'user',
        driver_kind: 'claude',
        archived_at: 0,
        create_at: 1000 - idx,
        update_at: 2000 - idx,
        delete_at: 0,
    }));
}

describe('components/agent_harness/sidebar/sidebar_thread_order', () => {
    beforeEach(() => {
        window.localStorage.clear();
    });

    test('computeVisibleActiveThreads handles 0, 5, 6, 14, and 65 threads with selected/busy promotion', () => {
        expect(computeVisibleActiveThreads([], {
            expanded: false,
            sectionCollapsed: false,
            selectedThreadId: '',
            statusById: {},
        })).toEqual({visible: [], hiddenCount: 0, hasOverflow: false});

        const five = makeThreads(['a', 'b', 'c', 'd', 'e']);
        const res5 = computeVisibleActiveThreads(five, {
            expanded: false,
            sectionCollapsed: false,
            selectedThreadId: '',
            statusById: {},
        });
        expect(res5.visible.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
        expect(res5.hiddenCount).toBe(0);
        expect(res5.hasOverflow).toBe(false);

        const fourteen = makeThreads(Array.from({length: 14}, (_, i) => `t${i + 1}`));
        const res14 = computeVisibleActiveThreads(fourteen, {
            expanded: false,
            sectionCollapsed: false,
            selectedThreadId: '',
            statusById: {},
        });
        expect(res14.visible.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4', 't5']);
        expect(res14.hiddenCount).toBe(9);
        expect(res14.hasOverflow).toBe(true);

        // Selecting thread 14 reveals it in underlying order without expanding all 14
        const resSelected14 = computeVisibleActiveThreads(fourteen, {
            expanded: false,
            sectionCollapsed: false,
            selectedThreadId: 't14',
            statusById: {},
        });
        expect(resSelected14.visible.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4', 't14']);
        expect(resSelected14.hiddenCount).toBe(9);

        // Busy threads (running, waiting_approval, waiting_input) beyond cap are all promoted
        const resBusy = computeVisibleActiveThreads(fourteen, {
            expanded: false,
            sectionCollapsed: false,
            selectedThreadId: 't14',
            statusById: {
                t7: 'running',
                t9: 'waiting_approval',
                t11: 'waiting_input',
            },
        });
        expect(resBusy.visible.map((t) => t.id)).toEqual(['t1', 't7', 't9', 't11', 't14']);
        expect(resBusy.hiddenCount).toBe(9);

        // More than 5 required threads (7 required => 7 visible)
        const sevenReqStatuses: Record<string, AgentThreadStatus> = {
            t2: 'running',
            t4: 'waiting_approval',
            t6: 'waiting_input',
            t8: 'running',
            t10: 'waiting_approval',
            t12: 'waiting_input',
        };
        const res7Req = computeVisibleActiveThreads(fourteen, {
            expanded: false,
            sectionCollapsed: false,
            selectedThreadId: 't14',
            statusById: sevenReqStatuses,
        });
        expect(res7Req.visible.map((t) => t.id)).toEqual(['t2', 't4', 't6', 't8', 't10', 't12', 't14']);
        expect(res7Req.hiddenCount).toBe(7);

        // Section collapsed retains only selected and busy threads
        const resCollapsed = computeVisibleActiveThreads(fourteen, {
            expanded: true,
            sectionCollapsed: true,
            selectedThreadId: 't14',
            statusById: {t7: 'running'},
        });
        expect(resCollapsed.visible.map((t) => t.id)).toEqual(['t7', 't14']);
        expect(resCollapsed.hasOverflow).toBe(false);

        // 65 threads expanded shows all 65 and still exposes hasOverflow=true (so Show less renders)
        const sixtyFive = makeThreads(Array.from({length: 65}, (_, i) => `k${i + 1}`));
        const res65 = computeVisibleActiveThreads(sixtyFive, {
            expanded: true,
            sectionCollapsed: false,
            selectedThreadId: '',
            statusById: {},
        });
        expect(res65.visible).toHaveLength(65);
        expect(res65.hiddenCount).toBe(0);
        expect(res65.hasOverflow).toBe(true);
    });

    test('reorderVisibleSliceInFullOrder preserves hidden slots on collapsed noncontiguous drops', () => {
        // Exact Astra example: full A B C D E F G, visible A B C D G, drag G before B => A G B C E F D
        const full = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
        const visible = ['A', 'B', 'C', 'D', 'G'];
        expect(reorderVisibleSliceInFullOrder(full, visible, 4, 1)).toEqual(['A', 'G', 'B', 'C', 'E', 'F', 'D']);

        // Same-position drop or missing participant cancels cleanly (returns null)
        expect(reorderVisibleSliceInFullOrder(full, visible, 2, 2)).toBeNull();
        expect(reorderVisibleSliceInFullOrder(['A', 'B', 'C'], visible, 4, 1)).toBeNull();
        expect(reorderVisibleSliceInFullOrder(full, visible, -1, 1)).toBeNull();
    });

    test('applyManualThreadOrder prepends new/restored threads and handles 700+ threads', () => {
        const ids = Array.from({length: 720}, (_, i) => `th_${i}`);
        const threads = makeThreads(ids);
        const manual = [...ids.slice(10), ...ids.slice(2, 10)];

        const ordered = applyManualThreadOrder(threads, manual);
        expect(ordered).toHaveLength(720);
        expect(ordered[0].id).toBe('th_0');
        expect(ordered[1].id).toBe('th_1');
        expect(ordered[2].id).toBe('th_10');

        const prepended = prependThreadIdToOrder(manual, 'th_500');
        expect(prepended[0]).toBe('th_500');
        expect(prepended.filter((id) => id === 'th_500')).toHaveLength(1);

        const removed = removeThreadIdFromOrder(prepended, 'th_500');
        expect(removed).not.toContain('th_500');

        const pruned = reconcileManualOrderAfterFullLoad(['th_0', 'th_deleted', 'th_1'], new Set(['th_0', 'th_1']));
        expect(pruned).toEqual(['th_0', 'th_1']);
    });

    test('storage helpers isolate accounts/basePaths, validate malformed data, and handle write failures', () => {
        const keyA = buildThreadOrderStorageKey('user_a', '/subpath');
        const keyB = buildThreadOrderStorageKey('user_b', '/subpath');
        expect(keyA).not.toBe(keyB);

        expect(saveStoredThreadOrder(keyA, ['t2', 't1', 't2'])).toBe(true);
        expect(loadStoredThreadOrder(keyA)).toEqual({order: ['t2', 't1'], malformed: false});
        expect(loadStoredThreadOrder(keyB)).toEqual({order: [], malformed: false});

        window.localStorage.setItem(keyA, '{bad-json');
        expect(loadStoredThreadOrder(keyA)).toEqual({order: [], malformed: true});

        window.localStorage.setItem(keyA, JSON.stringify({v: 99, order: ['t1']}));
        expect(loadStoredThreadOrder(keyA)).toEqual({order: [], malformed: true});

        const setItemSpy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('QuotaExceededError');
        });
        expect(saveStoredThreadOrder(keyA, ['t1'])).toBe(false);
        setItemSpy.mockRestore();
    });
});
