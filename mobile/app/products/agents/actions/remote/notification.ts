// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {isAgentHarnessEnabledForServer} from '@agents/queries/harness';
import harnessStore, {isTerminalRun} from '@agents/store/harness_store';
import {getCurrentUserId} from '@queries/servers/system';

import {fetchHarnessRunDetail} from './harness';

import type {Database} from '@nozbe/watermelondb';

// A push can target the already mounted thread. Neither the route lookup nor
// the initial post fetch will run again, so refresh its cached active turns.
export async function refreshNotifiedAgentRuns(serverUrl: string, database: Database, rootId: string, channelId: string) {
    const {threadsById, runDetailsByRunId} = harnessStore.getState(serverUrl);
    const candidates = Object.values(runDetailsByRunId).filter(({run, thread}) => {
        const chat = threadsById[run.agent_thread_id] ?? thread;
        return chat?.id === run.agent_thread_id && chat.root_post_id === rootId && chat.channel_id === channelId &&
            !chat.delete_at && !isTerminalRun(run.status);
    });
    if (!candidates.length) {
        return;
    }

    const isCurrentSession = harnessStore.captureSession(serverUrl);
    const [userId, enabled] = await Promise.all([getCurrentUserId(database), isAgentHarnessEnabledForServer(serverUrl)]);
    if (!enabled || !userId || !isCurrentSession()) {
        return;
    }

    const current = harnessStore.getState(serverUrl);
    for (const {run, thread} of candidates) {
        const chat = current.threadsById[run.agent_thread_id] ?? thread;
        if (chat?.owner_user_id === userId && !current.deletedThreadIds.has(run.agent_thread_id)) {
            fetchHarnessRunDetail(serverUrl, run.id);
        }
    }
}
