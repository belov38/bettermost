// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {combineLatest, distinctUntilChanged, endWith, from, map, type Observable, of as of$, startWith, switchMap, takeWhile} from 'rxjs';

import {fetchHarnessRunDetail, lookupHarnessThread} from '@agents/actions/remote/harness';
import {observeIsAgentHarnessEnabled, observeSystemAgentBotUserId} from '@agents/queries/harness';
import harnessStore, {isTerminalRun} from '@agents/store/harness_store';
import {isAgentPost, isPostRequester} from '@agents/utils';
import {General} from '@constants';
import {queryNewestThreadReplies} from '@queries/servers/post';
import {observeCurrentUserId} from '@queries/servers/system';

import type {AgentThread, AgentThreadDetail} from '@agents/types';
import type {Database} from '@nozbe/watermelondb';
import type ChannelModel from '@typings/database/models/servers/channel';
import type PostModel from '@typings/database/models/servers/post';

export function observeAgentConversation(database: Database, serverUrl: string, rootId: string, channel: Observable<ChannelModel | undefined>) {
    return channel.pipe(
        map((value) => (value?.type === General.DM_CHANNEL ? {id: value.id, name: value.name} : undefined)),
        distinctUntilChanged((a, b) => a?.id === b?.id && a?.name === b?.name),
        switchMap((dm) => {
            if (!dm) {
                return of$(undefined);
            }

            return combineLatest([observeIsAgentHarnessEnabled(database), observeCurrentUserId(database)]).pipe(
                switchMap(([enabled, userId]) => (enabled && userId ? observeOwnedThread(database, serverUrl, rootId, dm, userId) : of$(undefined))),
            );
        }),
        distinctUntilChanged(),
    );
}

function observeOwnedThread(database: Database, serverUrl: string, rootId: string, dm: Pick<ChannelModel, 'id' | 'name'>, userId: string) {
    const matches = (t: AgentThread) => t.root_post_id === rootId && t.channel_id === dm.id && t.owner_user_id === userId && !t.delete_at;

    const lookup = (id: string) => {
        return from(lookupHarnessThread(serverUrl, id)).pipe(
            map((detail) => {
                if (detail?.thread?.id !== id || !matches(detail.thread)) {
                    return undefined;
                }
                refreshMissingRequests(serverUrl, detail);
                return detail.thread;
            }),
            startWith(undefined),
        );
    };

    const state = harnessStore.observeState(serverUrl);
    const observeLookup = (id?: string) => {
        if (!id) {
            return of$(undefined);
        }

        // A deletion invalidates both a pending lookup and an already visible result.
        return state.pipe(
            map((value) => value.deletedThreadIds.has(id)),
            distinctUntilChanged(),
            takeWhile((deleted) => !deleted, true),
            switchMap((deleted) => (deleted ? of$(undefined) : lookup(id))),
        );
    };

    return state.pipe(
        map((value) => value.threadsById),
        distinctUntilChanged(),
        map((threads) => Object.values(threads).find(matches)),
        distinctUntilChanged(),

        // Logout completes the server stream. Cancel any inner lookup as well.
        endWith(null),
        switchMap((thread) => {
            if (thread !== undefined) {
                return of$(thread ?? undefined);
            }

            // Notifications can open the thread before the inbox has been loaded.
            return observeConversationId(database, rootId, dm, userId).pipe(switchMap(observeLookup));
        }),
    );
}

// A cached run skips its initial fetch. Use the notification only as a hint
// to refresh that run if we missed an approval event while disconnected.
function refreshMissingRequests(serverUrl: string, detail: AgentThreadDetail) {
    const {runDetailsByRunId, runtimeRequestsById} = harnessStore.getState(serverUrl);
    const runs = new Set<string>();
    for (const request of detail.pending_requests ?? []) {
        const run = runDetailsByRunId[request.run_id]?.run;
        if (run?.agent_thread_id === detail.thread.id && !isTerminalRun(run.status) && request.agent_thread_id === detail.thread.id &&
            request.status === 'pending' && !runtimeRequestsById[request.id]) {
            runs.add(request.run_id);
        }
    }
    for (const runId of runs) {
        fetchHarnessRunDetail(serverUrl, runId);
    }
}

function observeConversationId(database: Database, rootId: string, dm: Pick<ChannelModel, 'id' | 'name'>, userId: string) {
    return observeSystemAgentBotUserId(database).pipe(
        switchMap((botId) => {
            if (!botId || !dm.name.split('__').includes(botId)) {
                return of$(undefined);
            }

            return queryNewestThreadReplies(database, rootId, 10).observe().pipe(
                map((posts) => findConversationId(posts, dm.id, botId, userId)),
            );
        }),
        distinctUntilChanged(),
    );
}

function findConversationId(posts: PostModel[], channelId: string, botId: string, userId: string) {
    const reply = posts.find((post) => post.channelId === channelId && post.userId === botId &&
        isAgentPost(post) && isPostRequester(post, userId));
    const id = reply?.props?.harness_thread_id;
    return typeof id === 'string' && /^[a-z0-9]{26}$/.test(id) ? id : undefined;
}
