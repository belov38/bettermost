// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {firstValueFrom, of as of$} from 'rxjs';

import {observeIsAgentHarnessEnabled, observeSystemAgentBotUserId} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';
import {General} from '@constants';
import NetworkManager from '@managers/network_manager';
import {queryNewestThreadReplies} from '@queries/servers/post';
import {observeCurrentUserId} from '@queries/servers/system';

import {observeAgentConversation} from './observe';

import type {AgentRunDetail, AgentRuntimeRequest, AgentThread} from '@agents/types';
import type {Database} from '@nozbe/watermelondb';
import type ChannelModel from '@typings/database/models/servers/channel';
import type PostModel from '@typings/database/models/servers/post';

jest.mock('@managers/network_manager', () => ({getClient: jest.fn()}));
jest.mock('@agents/queries/harness', () => ({observeIsAgentHarnessEnabled: jest.fn(), observeSystemAgentBotUserId: jest.fn()}));
jest.mock('@queries/servers/post', () => ({queryNewestThreadReplies: jest.fn()}));
jest.mock('@queries/servers/system', () => ({observeCurrentUserId: jest.fn()}));

const getHarnessThread = jest.fn();
const getHarnessRun = jest.fn();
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

const run = {id: 'r'.repeat(26), agent_thread_id: thread.id};
const cachedRun = {run, requests: [], items: []} as unknown as AgentRunDetail;
const request = {id: 'approval', run_id: run.id, agent_thread_id: thread.id, status: 'pending'} as AgentRuntimeRequest;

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
        jest.mocked(NetworkManager.getClient).mockReturnValue({getHarnessThread, getHarnessRun} as unknown as ReturnType<typeof NetworkManager.getClient>);
        getHarnessThread.mockResolvedValue({thread});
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
        expect(getHarnessThread).not.toHaveBeenCalled();
    });

    it('restores a verified notification without overwriting a newer approval', async () => {
        mockReplies('bot');
        harnessStore.setRunDetail(serverUrl, cachedRun);
        getHarnessThread.mockResolvedValueOnce({thread, pending_requests: [request]});
        const updates = jest.fn();
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe(updates);
        expect(getHarnessThread).toHaveBeenCalledWith(thread.id);
        expect(updates).toHaveBeenLastCalledWith(undefined);
        harnessStore.upsertRuntimeRequest(serverUrl, {...request, status: 'approved'});
        await new Promise(setImmediate);
        expect(updates).toHaveBeenLastCalledWith(thread);
        expect(harnessStore.getState(serverUrl).runtimeRequestsById.approval.status).toBe('approved');

        expect(getHarnessRun).not.toHaveBeenCalled();
        const renamed = {...thread, title: 'Updated'};
        harnessStore.upsertThread(serverUrl, renamed);
        expect(updates).toHaveBeenLastCalledWith(renamed);
        expect(getHarnessThread).toHaveBeenCalledTimes(1);
        subscription.unsubscribe();
    });

    it('refreshes a cached run when the notification reveals a missed request', async () => {
        mockReplies('bot');
        harnessStore.setRunDetail(serverUrl, cachedRun);
        getHarnessThread.mockResolvedValueOnce({thread, pending_requests: [request]});
        const refreshed = {...request, payload: {title: 'Current title'}};
        getHarnessRun.mockResolvedValueOnce({...cachedRun, requests: [refreshed]});
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe();
        await new Promise(setImmediate);
        expect(getHarnessRun).toHaveBeenCalledWith(run.id);
        expect(harnessStore.getState(serverUrl).runtimeRequestsById.approval).toEqual(refreshed);
        subscription.unsubscribe();
    });

    it('ignores a late notification lookup after deletion, including its approval hints', async () => {
        mockReplies('bot');
        harnessStore.setRunDetail(serverUrl, cachedRun);
        getHarnessThread.mockResolvedValueOnce({thread, pending_requests: [request]});
        const updates = jest.fn();
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe(updates);
        expect(getHarnessThread).toHaveBeenCalledWith(thread.id);
        harnessStore.handleThreadUpdated(serverUrl, {thread, action: 'deleted'});
        await new Promise(setImmediate);
        subscription.unsubscribe();
        expect(updates.mock.calls).toEqual([[undefined]]);
        expect(getHarnessRun).not.toHaveBeenCalled();
    });

    it('clears a visible notification conversation only when that conversation is deleted', async () => {
        mockReplies('bot');
        const updates = jest.fn();
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe(updates);
        await new Promise(setImmediate);
        harnessStore.removeThread(serverUrl, 'other');
        expect(updates).toHaveBeenLastCalledWith(thread);
        harnessStore.handleThreadUpdated(serverUrl, {thread, action: 'deleted'});
        subscription.unsubscribe();
        expect(updates).toHaveBeenLastCalledWith(undefined);
        expect(getHarnessThread).toHaveBeenCalledTimes(1);
    });

    it('drops an in-flight notification lookup when the server session ends', async () => {
        mockReplies('bot');
        const updates = jest.fn();
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe(updates);
        expect(getHarnessThread).toHaveBeenCalledTimes(1);
        harnessStore.removeServer(serverUrl);
        await new Promise(setImmediate);
        expect(harnessStore.getState(serverUrl).threadsById).toEqual({});
        expect(updates).toHaveBeenCalledTimes(1);
        expect(updates).toHaveBeenCalledWith(undefined);
        subscription.unsubscribe();
    });

    it.each([
        {owner_user_id: 'someone-else'},
        {channel_id: 'another-dm'},
        {root_post_id: 'another-root'},
        {id: 'another-thread'},
        {delete_at: 1},
    ])('rejects a notification lookup with mismatched thread data %o', async (change) => {
        mockReplies('bot');
        getHarnessThread.mockResolvedValueOnce({thread: {...thread, ...change}});
        const updates = jest.fn();
        const subscription = observeAgentConversation(database, serverUrl, 'root', of$(channel)).subscribe(updates);
        await new Promise(setImmediate);
        expect(updates).toHaveBeenCalledTimes(1);
        expect(updates).toHaveBeenCalledWith(undefined);
        subscription.unsubscribe();
    });
});
