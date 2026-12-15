// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {waitFor} from '@testing-library/react-native';

import * as localThread from '@actions/local/thread';
import * as remoteChannel from '@actions/remote/channel';
import * as remotePost from '@actions/remote/post';
import harnessStore from '@agents/store/harness_store';
import {ActionType, General} from '@constants';
import {SYSTEM_IDENTIFIERS} from '@constants/database';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getThreadById} from '@queries/servers/thread';
import TestHelper from '@test/test_helper';
import {advanceTimers, disableFakeTimers, enableFakeTimers} from '@test/timer_helpers';
import {deleteDownloadedFiles} from '@utils/file';

import {
    fetchThread,
    updateTeamThreadsAsRead,
    markThreadAsRead,
    markThreadAsUnread,
    updateThreadFollowing,
    fetchThreads,
    syncTeamThreads,
    loadEarlierThreads,
    fetchAndSwitchToThread,
    syncThreadsIfNeeded,
    batchTeamThreadSync,
} from './thread';

import type {AgentRunDetail, AgentRuntimeRequest, AgentThread} from '@agents/types';
import type {Client} from '@client/rest';
import type ServerDataOperator from '@database/operator/server_data_operator';

const serverUrl = 'baseHandler.test.com';
let operator: ServerDataOperator;

const channelId = 'channelid1';
const teamId = 'teamid1';

const team: Team = {
    id: teamId,
    name: 'team1',
} as Team;

const user1 = {id: 'userid1', username: 'user1', email: 'user1@mattermost.com', roles: ''} as UserProfile;

const post1 = TestHelper.fakePost({channel_id: channelId, id: 'postid1'});

const thread1: Thread = {id: 'postid1',
    reply_count: 1,
    last_reply_at: 1,
    last_viewed_at: 1,
    participants: [user1],
    post: {id: 'postid1',
        channel_id: channelId,
        create_at: 1,
        message: 'post1',
        user_id: user1.id} as Post,
    unread_replies: 0,
    unread_mentions: 0,
    delete_at: 0,
};

const threads = [
    thread1,
] as ThreadWithLastFetchedAt[];

const throwFunc = () => {
    throw Error('error');
};

const partialClient: Partial<Client> = {
    getHarnessRun: jest.fn(),
    getThread: jest.fn((userId: string, _teamId: string, threadId: string) => Promise.resolve({...thread1, id: threadId})),
    updateTeamThreadsAsRead: jest.fn(),
    markThreadAsRead: jest.fn(),
    markThreadAsUnread: jest.fn(),
    updateThreadFollow: jest.fn(),
    getThreads: jest.fn(() => Promise.resolve({threads, total: threads.length, total_unread_mentions: 0, total_unread_threads: 0})),
};
const mockClient = partialClient as Client;

jest.mock('@utils/file', () => ({
    ...jest.requireActual('@utils/file'),
    deleteDownloadedFiles: jest.fn(),
}));

let mockGetIsCRTEnabled: jest.Mock;
jest.mock('@queries/servers/thread', () => {
    const original = jest.requireActual('@queries/servers/thread');
    mockGetIsCRTEnabled = jest.fn(() => true);
    return {
        ...original,
        getIsCRTEnabled: mockGetIsCRTEnabled,
    };
});

describe('thread remote actions', () => {
    beforeAll(() => {

        // @ts-ignore
        NetworkManager.getClient = () => mockClient;
    });

    beforeEach(async () => {
        await DatabaseManager.init([serverUrl]);
        operator = DatabaseManager.serverDatabases[serverUrl]!.operator;
    });

    afterEach(async () => {
        await DatabaseManager.destroyServerDatabase(serverUrl);
    });

    describe('get threads', () => {
        it('fetchThread - handle error', async () => {
            jest.mocked(mockClient.getThread).mockImplementationOnce(jest.fn(throwFunc));
            const result = await fetchThread(serverUrl, teamId, thread1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('fetchThread - base case', async () => {
            const result = await fetchThread(serverUrl, teamId, thread1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
            expect(result.data).toBeDefined();
        });

        it('fetchThreads - handle error', async () => {
            const result = await fetchThreads('foo', '', {});
            expect(result).toBeDefined();
            expect(result.error).toBeTruthy();
        });

        it('fetchThreads - no current user', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});

            const result = await fetchThreads(serverUrl, team.id, {});
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
            expect(result.error).toBe('currentUser not found');
        });

        it('fetchThreads - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            const result = await fetchThreads(serverUrl, team.id, {});
            expect(result).toBeDefined();
            expect(result.error).toBeFalsy();
            expect(result.threads).toBeDefined();
            expect(result.threads?.[0].id).toBe(thread1.id);
        });

        it('syncTeamThreads - handle error', async () => {
            const result = await syncTeamThreads('foo', '');
            expect(result).toBeDefined();
            expect(result.error).toBeTruthy();
        });

        it('syncTeamThreads - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            const result = await syncTeamThreads(serverUrl, team.id);
            expect(result).toBeDefined();
            expect(result.error).toBeFalsy();
            expect(result.models).toBeDefined();
            expect(result.models?.length).toBe(4); // 1 thread, 1 thread participant, 1 latest thread in team, 1 team thread sync (the unread thread is actually the latest so it the duplicate is removed)

            // Sync again after first sync
            const result2 = await syncTeamThreads(serverUrl, team.id);
            expect(result2).toBeDefined();
            expect(result2.error).toBeFalsy();
            expect(result2.models).toBeDefined();
            expect(result2.models?.length).toBe(1); // 1 team thread sync
        });

        it('syncThreadsIfNeeded - handle error', async () => {
            const result = await syncThreadsIfNeeded('foo', true, []);
            expect(result).toBeDefined();
            expect(result.error).toBeTruthy();
        });

        it('syncThreadsIfNeeded - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            const result = await syncThreadsIfNeeded(serverUrl, true, [team]);
            expect(result).toBeDefined();
            expect(result.error).toBeFalsy();
            expect(result.models).toBeDefined();
            expect(result.models?.length).toBe(4); // 1 thread, 1 thread participant, 1 latest thread in team, 1 team thread sync (the unread thread is actually the latest so it the duplicate is removed)
        });

        it('syncThreadsIfNeeded - should hand revoked files to the caller in fetchOnly mode and delete them only after its own batch otherwise', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});
            const cachedFile = TestHelper.fakeFileInfo({id: 'revokedfileid', post_id: thread1.id});
            const redactedThread = {...thread1, post: {...thread1.post, metadata: {redacted_file_count: 1}}};
            jest.mocked(mockClient.getThreads).mockResolvedValue({threads: [redactedThread], total: 1, total_unread_mentions: 0, total_unread_threads: 0});
            jest.mocked(deleteDownloadedFiles).mockClear();

            await operator.handleFiles({files: [cachedFile], prepareRecordsOnly: false});
            const fetchOnly = await syncThreadsIfNeeded(serverUrl, true, [team], true);
            expect(fetchOnly.revokedFiles?.map((f) => f.id)).toEqual([cachedFile.id]);
            expect(deleteDownloadedFiles).not.toHaveBeenCalled();

            const saved = await syncThreadsIfNeeded(serverUrl, true, [team]);
            expect(saved.error).toBeFalsy();
            expect(deleteDownloadedFiles).toHaveBeenCalledWith(serverUrl, saved.revokedFiles);
            expect(saved.revokedFiles?.map((f) => f.id)).toEqual([cachedFile.id]);

            jest.mocked(mockClient.getThreads).mockImplementation(() => Promise.resolve({threads, total: threads.length, total_unread_mentions: 0, total_unread_threads: 0}));
        });

        it('loadEarlierThreads - handle error', async () => {
            const result = await loadEarlierThreads('foo', '', '');
            expect(result).toBeDefined();
            expect(result.error).toBeTruthy();
        });

        it('loadEarlierThreads - no current user', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});

            const result = await loadEarlierThreads(serverUrl, team.id, thread1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
            expect(result.error).toBe('currentUser not found');
        });

        it('loadEarlierThreads - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            const result = await loadEarlierThreads(serverUrl, team.id, thread1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
            expect(result.threads).toBeDefined();
            expect(result.threads?.[0].id).toBe(thread1.id);
            expect(result.models).toBeDefined();
            expect(result.models?.length).toBe(4); // 1 thread, 1 thread participant, 1 thread in team, 1 team thread sync
        });

        it('fetchAndSwitchToThread - handle error', async () => {
            const result = await fetchAndSwitchToThread('foo', '');
            expect(result).toBeDefined();
            expect(result.error).toBeTruthy();
        });

        it('waits for an uncached root and its channel before opening a newly created chat', async () => {
            let finishRoot!: () => void;
            let finishChannel!: () => void;
            const load = jest.spyOn(remotePost, 'fetchPostThread').mockImplementationOnce(async () => {
                await new Promise<void>((resolve) => {
                    finishRoot = resolve;
                });
                return {posts: [post1], redactionVerifiedEpoch: 0};
            });
            const channel = jest.spyOn(remoteChannel, 'fetchMyChannel').mockImplementationOnce(async () => {
                await new Promise<void>((resolve) => {
                    finishChannel = resolve;
                });
                return {channels: [], memberships: []};
            });
            const open = jest.spyOn(localThread, 'switchToThread').mockResolvedValueOnce({});
            try {
                const opening = fetchAndSwitchToThread(serverUrl, post1.id);
                await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
                expect(channel).not.toHaveBeenCalled();
                expect(open).not.toHaveBeenCalled();
                await operator.handlePosts({
                    actionType: ActionType.POSTS.RECEIVED_IN_THREAD,
                    order: [post1.id],
                    posts: [post1],
                    prepareRecordsOnly: false,
                });
                finishRoot();
                await waitFor(() => expect(channel).toHaveBeenCalledWith(serverUrl, '', channelId, false, undefined));
                expect(open).not.toHaveBeenCalled();
                await operator.handleChannel({channels: [TestHelper.fakeChannel({id: channelId})], prepareRecordsOnly: false});
                finishChannel();
                expect(await opening).toEqual({});
                expect(open).toHaveBeenCalledWith(serverUrl, post1.id, false, undefined);
            } finally {
                load.mockRestore();
                channel.mockRestore();
                open.mockRestore();
            }
        });

        it('does not switch after the inbox cancels a pending channel load', async () => {
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });
            const controller = new AbortController();
            const channel = jest.spyOn(remoteChannel, 'fetchMyChannel').mockImplementationOnce(async () => {
                controller.abort();
                return {channels: [], memberships: []};
            });
            const open = jest.spyOn(localThread, 'switchToThread').mockResolvedValueOnce({});
            try {
                await fetchAndSwitchToThread(serverUrl, post1.id, false, undefined, controller.signal);
                expect(channel).toHaveBeenCalled();
                expect(open).not.toHaveBeenCalled();
            } finally {
                channel.mockRestore();
                open.mockRestore();
            }
        });

        it('returns the local navigation error when the current user is missing', async () => {
            await operator.handleChannel({channels: [TestHelper.fakeChannel({id: channelId})], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });
            expect(await fetchAndSwitchToThread(serverUrl, post1.id)).toEqual({error: 'User not found'});
        });

        it('recovers a missed approval on notification even when the conversation and run are cached', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});
            await operator.handleConfigs({configs: [{id: 'EnableAgentHarness', value: 'true'}], configsToDelete: [], prepareRecordsOnly: false});
            await operator.handleChannel({channels: [TestHelper.fakeChannel({id: channelId, type: General.DM_CHANNEL})], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });
            const thread = {id: 'chat', owner_user_id: user1.id, root_post_id: post1.id, channel_id: channelId} as AgentThread;
            const detail = {run: {id: 'run', agent_thread_id: thread.id, status: 'running'}, requests: [], items: []} as unknown as AgentRunDetail;
            const request = {id: 'approval', agent_thread_id: thread.id, run_id: detail.run.id, status: 'pending'} as AgentRuntimeRequest;
            harnessStore.upsertThread(serverUrl, thread);
            harnessStore.setRunDetail(serverUrl, detail);
            harnessStore.setRunDetail(serverUrl, {...detail, run: {...detail.run, id: 'finished', status: 'completed'}});
            harnessStore.setRunDetail(serverUrl, {...detail, run: {...detail.run, id: 'other', agent_thread_id: 'unrelated'}});
            const deleted = {...thread, id: 'deleted'};
            harnessStore.setRunDetail(serverUrl, {...detail, thread: deleted, run: {...detail.run, id: 'stale', agent_thread_id: deleted.id}});
            harnessStore.removeThread(serverUrl, deleted.id);
            jest.mocked(mockClient.getHarnessRun).mockResolvedValueOnce({...detail, requests: [request]});
            const open = jest.spyOn(localThread, 'switchToThread').mockResolvedValue({});
            try {
                await fetchAndSwitchToThread(serverUrl, post1.id, false);
                expect(mockClient.getHarnessRun).not.toHaveBeenCalled();
                await fetchAndSwitchToThread(serverUrl, post1.id, true);
                await waitFor(() => expect(harnessStore.getState(serverUrl).runtimeRequestsById.approval).toEqual(request));
                expect(mockClient.getHarnessRun).toHaveBeenCalledTimes(1);
                expect(mockClient.getHarnessRun).toHaveBeenCalledWith(detail.run.id);
            } finally {
                open.mockRestore();
                harnessStore.removeServer(serverUrl);
            }
        });

        it('fetchAndSwitchToThread - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});
            await operator.handleChannel({channels: [TestHelper.fakeChannel({id: channelId})], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });
            await operator.handleThreads({threads, prepareRecordsOnly: false, teamId: team.id});

            const result = await fetchAndSwitchToThread(serverUrl, thread1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });
    });

    describe('update threads', () => {
        it('updateTeamThreadsAsRead - handle error', async () => {
            jest.mocked(mockClient.updateTeamThreadsAsRead).mockImplementationOnce(jest.fn(throwFunc));
            const result = await updateTeamThreadsAsRead(serverUrl, teamId);
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('updateTeamThreadsAsRead - base case', async () => {
            const result = await updateTeamThreadsAsRead(serverUrl, teamId);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('markThreadAsRead - handle error', async () => {
            const result = await markThreadAsRead('foo', '', '');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('markThreadAsRead - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_TEAM_ID, value: teamId}], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });

            const result = await markThreadAsRead(serverUrl, undefined, thread1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('markThreadAsUnread - handle error', async () => {
            const result = await markThreadAsUnread('foo', '', '', '');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('markThreadAsUnread - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_TEAM_ID, value: teamId}], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });

            const result = await markThreadAsUnread(serverUrl, '', thread1.id, post1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('markThreadAsUnread - persists unread_replies/unread_mentions from API response', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_TEAM_ID, value: teamId}], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });
            await operator.handleThreads({threads, prepareRecordsOnly: false, teamId: team.id});

            // The server response carries the authoritative unread counts; the action
            // must write those into the local thread record (not the defaults).
            jest.mocked(mockClient.markThreadAsUnread).mockResolvedValueOnce({unread_replies: 5, unread_mentions: 3});

            const result = await markThreadAsUnread(serverUrl, '', thread1.id, post1.id);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();

            const updated = await getThreadById(DatabaseManager.serverDatabases[serverUrl]!.database, thread1.id);
            expect(updated).toBeDefined();
            expect(updated!.unreadReplies).toBe(5);
            expect(updated!.unreadMentions).toBe(3);
        });

        it('updateThreadFollowing - handle error', async () => {
            const result = await updateThreadFollowing('foo', '', '', false, false);
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('updateThreadFollowing - base case', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_TEAM_ID, value: teamId}], prepareRecordsOnly: false});
            await operator.handlePosts({
                actionType: ActionType.POSTS.RECEIVED_IN_CHANNEL,
                order: [post1.id],
                posts: [post1],
                prepareRecordsOnly: false,
            });
            await operator.handleThreads({threads, prepareRecordsOnly: false, teamId: team.id});

            const result = await updateThreadFollowing(serverUrl, '', thread1.id, true, true);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });
    });

    describe('batchTeamThreadSync', () => {
        const teamFilter = (id: string) => {
            return (call: unknown[]) => call[1] === id && call[6] === undefined;
        };

        // fetchThreads calls the function twice: once for unreads and once for latests.
        const allCallsFilter = (call: unknown[]) => call[6] === undefined;

        beforeEach(() => {
            enableFakeTimers();
            jest.mocked(mockClient.getThreads).mockClear();
        });

        afterEach(() => {
            disableFakeTimers();
        });

        it('returns early when CRT is disabled', async () => {
            mockGetIsCRTEnabled.mockResolvedValueOnce(false);

            await batchTeamThreadSync(serverUrl, teamId);
            await advanceTimers(600);

            expect(mockClient.getThreads).not.toHaveBeenCalled();
        });

        it('schedules sync after timeout when CRT is enabled', async () => {
            mockGetIsCRTEnabled.mockResolvedValue(true);
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            await batchTeamThreadSync(serverUrl, teamId);
            expect(mockClient.getThreads).not.toHaveBeenCalled();

            await advanceTimers(500);
            const getThreadsCalls = jest.mocked(mockClient.getThreads).mock.calls;
            expect(getThreadsCalls.filter(teamFilter(teamId))).toHaveLength(1);
            expect(getThreadsCalls.filter(allCallsFilter)).toHaveLength(1);
        });

        it('batches multiple teamIds and syncs each after timeout', async () => {
            mockGetIsCRTEnabled.mockResolvedValue(true);
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            await batchTeamThreadSync(serverUrl, teamId);
            await batchTeamThreadSync(serverUrl, 'teamid2');
            expect(mockClient.getThreads).not.toHaveBeenCalled();

            await advanceTimers(500);
            const getThreadsCalls = jest.mocked(mockClient.getThreads).mock.calls;
            expect(getThreadsCalls.filter(teamFilter(teamId))).toHaveLength(1);
            expect(getThreadsCalls.filter(teamFilter('teamid2'))).toHaveLength(1);
            expect(getThreadsCalls.filter(allCallsFilter)).toHaveLength(2);
        });

        it('calling several times for the same team id does not create multiple calls', async () => {
            mockGetIsCRTEnabled.mockResolvedValue(true);
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            await batchTeamThreadSync(serverUrl, teamId);
            await batchTeamThreadSync(serverUrl, teamId);

            await advanceTimers(500);
            const getThreadsCalls = jest.mocked(mockClient.getThreads).mock.calls;
            expect(getThreadsCalls.filter(teamFilter(teamId))).toHaveLength(1);
            expect(getThreadsCalls.filter(allCallsFilter)).toHaveLength(1);
        });

        it('includes direct channels when empty teamId is in batch only once', async () => {
            mockGetIsCRTEnabled.mockResolvedValue(true);
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});

            await batchTeamThreadSync(serverUrl, '');
            await batchTeamThreadSync(serverUrl, teamId);
            await batchTeamThreadSync(serverUrl, 'teamid2');
            await batchTeamThreadSync(serverUrl, 'teamid3');

            await advanceTimers(500);
            const getThreadsCalls = jest.mocked(mockClient.getThreads).mock.calls;
            expect(getThreadsCalls.filter(teamFilter(teamId)).length).toBe(1);
            expect(getThreadsCalls.filter(teamFilter('teamid2')).length).toBe(1);
            expect(getThreadsCalls.filter(teamFilter('teamid3')).length).toBe(1);
            expect(getThreadsCalls.filter(allCallsFilter)).toHaveLength(3);
            expect(getThreadsCalls.filter((call) => call[10] === false && call[6] === undefined).length).toBe(1);
        });

        it('logs error when syncTeamThreads returns error', async () => {
            mockGetIsCRTEnabled.mockResolvedValue(true);
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});
            await operator.handleUsers({users: [user1], prepareRecordsOnly: false});
            const logErrorSpy = jest.spyOn(require('@utils/log'), 'logError').mockImplementation(() => {});
            jest.mocked(mockClient.getThreads).mockImplementationOnce(() => {
                throw new Error('sync failed');
            });

            await batchTeamThreadSync(serverUrl, teamId);
            await advanceTimers(500);

            expect(logErrorSpy).toHaveBeenCalledWith('batchTeamThreadSync: Error', expect.any(Error));
            logErrorSpy.mockRestore();
        });
    });
});
