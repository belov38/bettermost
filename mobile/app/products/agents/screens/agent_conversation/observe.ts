// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {combineLatest, distinctUntilChanged, map, type Observable, of as of$, switchMap, tap} from 'rxjs';

import {fetchHarnessThread} from '@agents/actions/remote/harness';
import {observeIsAgentHarnessEnabled, observeSystemAgentBotUserId} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';
import {isAgentPost, isPostRequester} from '@agents/utils';
import {General} from '@constants';
import {queryNewestThreadReplies} from '@queries/servers/post';
import {observeCurrentUserId} from '@queries/servers/system';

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
    return harnessStore.observeState(serverUrl).pipe(
        map((state) => state.threadsById),
        distinctUntilChanged(),
        map((threads) => Object.values(threads).find((t) => t.root_post_id === rootId &&
            t.channel_id === dm.id && t.owner_user_id === userId && !t.delete_at)),
        distinctUntilChanged(),
        switchMap((thread) => {
            if (thread) {
                return of$(thread);
            }

            // Notifications can open the thread before the inbox has been loaded.
            return observeConversationId(database, rootId, dm, userId).pipe(
                tap((id) => {
                    if (id) {
                        fetchHarnessThread(serverUrl, id);
                    }
                }),
                map(() => undefined),
            );
        }),
    );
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
