// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {firstValueFrom, of as of$} from 'rxjs';

import {fetchHarnessThread} from '@agents/actions/remote/harness';
import {observeIsAgentHarnessEnabled, observeSystemAgentBotUserId} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';
import {General} from '@constants';
import {queryNewestThreadReplies} from '@queries/servers/post';
import {observeCurrentUserId} from '@queries/servers/system';

import {observeAgentConversation} from './observe';

import type {AgentThread} from '@agents/types';
import type {Database} from '@nozbe/watermelondb';
import type ChannelModel from '@typings/database/models/servers/channel';
import type PostModel from '@typings/database/models/servers/post';

jest.mock('@agents/actions/remote/harness', () => ({fetchHarnessThread: jest.fn()}));
jest.mock('@agents/queries/harness', () => ({observeIsAgentHarnessEnabled: jest.fn(), observeSystemAgentBotUserId: jest.fn()}));
jest.mock('@queries/servers/post', () => ({queryNewestThreadReplies: jest.fn()}));
jest.mock('@queries/servers/system', () => ({observeCurrentUserId: jest.fn()}));

const serverUrl = 'https://chat.bettermost.org';
const database = {} as Database;
const channel = {id: 'dm', type: General.DM_CHANNEL, name: 'owner__bot'} as ChannelModel;
const thread = {
    id: 'a'.repeat(26),
    channel_id: channel.id,
    owner_user_id: 'owner',
    bot_user_id: 'bot',
    root_post_id: 'root',
} as AgentThread;

function mockReplies(userId: string) {
    const reply = {
        channelId: channel.id,
        userId,
        type: 'custom_llmbot',
        props: {
            harness_thread_id: thread.id,
            llm_requester_user_id: 'owner',
        },
    } as unknown as PostModel;
    jest.mocked(queryNewestThreadReplies).mockReturnValue({observe: () => of$([reply])} as ReturnType<typeof queryNewestThreadReplies>);
}

describe('agent conversation routing', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(serverUrl);
        jest.mocked(observeCurrentUserId).mockReturnValue(of$('owner'));
        jest.mocked(observeIsAgentHarnessEnabled).mockReturnValue(of$(true));
        jest.mocked(observeSystemAgentBotUserId).mockReturnValue(of$('bot'));
        mockReplies('someone-else');
    });

    it('only uses an enabled, owned conversation matching this DM and root', async () => {
        harnessStore.upsertThread(serverUrl, thread);
        const result = observeAgentConversation(database, serverUrl, 'root', of$(channel));
        expect(await firstValueFrom(result)).toBe(thread);
        expect(queryNewestThreadReplies).not.toHaveBeenCalled();

        expect(await firstValueFrom(observeAgentConversation(database, serverUrl, 'different-root', of$(channel)))).toBeUndefined();
        const publicChannel = {...channel, type: General.OPEN_CHANNEL} as ChannelModel;
        expect(await firstValueFrom(observeAgentConversation(database, serverUrl, 'root', of$(publicChannel)))).toBeUndefined();
        harnessStore.upsertThread(serverUrl, {...thread, owner_user_id: 'other'});
        expect(await firstValueFrom(result)).toBeUndefined();
        harnessStore.upsertThread(serverUrl, thread);
        jest.mocked(observeIsAgentHarnessEnabled).mockReturnValue(of$(false));
        expect(await firstValueFrom(result)).toBeUndefined();
        expect(fetchHarnessThread).not.toHaveBeenCalled();
    });

    it('restores a notification-opened conversation from a system bot reply only after the thread is verified', () => {
        mockReplies('bot');
        const updates = jest.fn();
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe(updates);
        expect(fetchHarnessThread).toHaveBeenCalledWith(serverUrl, thread.id);
        expect(updates).toHaveBeenLastCalledWith(undefined);
        harnessStore.upsertThread(serverUrl, thread);
        expect(updates).toHaveBeenLastCalledWith(thread);
        expect(fetchHarnessThread).toHaveBeenCalledTimes(1);
        subscription.unsubscribe();
    });
});
