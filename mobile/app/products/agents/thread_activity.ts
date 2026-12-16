// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {defineMessages} from 'react-intl';

import {isTerminalRun} from '@agents/store/harness_store';

import type {AgentRun, AgentRunDetail, AgentRunStatus, AgentRuntimeRequest} from '@agents/types';

export const activityMessages = defineMessages({
    queued: {id: 'agents.threads_list.queued', defaultMessage: 'Queued'},
    provisioning_environment: {id: 'agents.threads_list.preparing', defaultMessage: 'Preparing workspace…'},
    running: {id: 'agents.threads_list.running', defaultMessage: 'Working…'},
    waiting_approval: {id: 'agents.harness.request.approval', defaultMessage: 'Approval required'},
    waiting_input: {id: 'agents.harness.request.user_input', defaultMessage: 'Agent needs your input'},
    failed: {id: 'agents.threads_list.failed', defaultMessage: 'Task failed'},
    interrupted: {id: 'agents.harness.post.interrupted', defaultMessage: 'Stopped'},
    completed: {id: 'agents.harness.post.completed', defaultMessage: 'Completed'},
});

export const needsAttention = (status?: AgentRunStatus) => status === 'waiting_input' || status === 'waiting_approval';

// Requests can arrive before the corresponding run or after a newer run has
// finished. The home list and agent inbox should agree about what still needs input.
export function getThreadActivity(details: Record<string, AgentRunDetail>, requests: Record<string, AgentRuntimeRequest>) {
    const latest = new Map<string, AgentRun>();
    const activity = new Map<string, AgentRunStatus>();
    for (const {run} of Object.values(details)) {
        const previous = latest.get(run.agent_thread_id);
        if (!previous || run.create_at > previous.create_at) {
            latest.set(run.agent_thread_id, run);
            activity.set(run.agent_thread_id, run.status);
        }
    }

    for (const request of Object.values(requests)) {
        if (request.status !== 'pending') {
            continue;
        }
        const threadId = request.agent_thread_id;
        const run = latest.get(threadId);
        if (run && ((run.id === request.run_id && isTerminalRun(run.status)) ||
            (run.id !== request.run_id && (details[request.run_id] || run.create_at >= request.create_at)))) {
            continue;
        }
        activity.set(threadId, request.kind === 'user_input' ? 'waiting_input' : 'waiting_approval');
    }
    return activity;
}
