// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {getThreadActivity, needsAttention} from './thread_activity';

import type {AgentRunDetail, AgentRunStatus, AgentRuntimeRequest} from '@agents/types';

function detail(id: string, status: AgentRunStatus, time: number): AgentRunDetail {
    return {
        run: {agent_thread_id: 'thread', id, status, create_at: time, driver_kind: 'codex', started_at: time, completed_at: 0},
        items: [],
        requests: [],
    };
}

function pending(id: string, time: number): AgentRuntimeRequest {
    return {agent_thread_id: 'thread', run_id: id, status: 'pending', create_at: time, kind: 'user_input'} as AgentRuntimeRequest;
}

describe('agent conversation activity', () => {
    it('uses pending questions and approvals before the corresponding run arrives', () => {
        const question = pending('new', 40);
        const older = {run: detail('run', 'completed', 20)};
        expect(getThreadActivity(older, {question}).get('thread')).toBe('waiting_input');
        const approval = {...question, kind: 'approval' as const};
        expect(getThreadActivity({}, {approval}).get('thread')).toBe('waiting_approval');
        expect(needsAttention('waiting_approval')).toBe(true);
        expect(needsAttention('running')).toBe(false);
    });

    it('does not present stale pending requests after completion, cancellation or a newer task', () => {
        const requests = {x: pending('first', 30)};
        expect(getThreadActivity({first: detail('first', 'completed', 10)}, requests).get('thread')).toBe('completed');
        expect(getThreadActivity({first: detail('first', 'interrupted', 10)}, requests).get('thread')).toBe('interrupted');
        const newest = detail('newest', 'running', 40);
        expect(getThreadActivity({newest, first: detail('first', 'running', 10)}, requests).get('thread')).toBe('running');
    });

    it('ignores answered requests', () => {
        expect(getThreadActivity({}, {x: {...pending('first', 10), status: 'answered'}}).size).toBe(0);
    });
});
