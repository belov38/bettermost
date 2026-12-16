// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentRuntimeRequest,
    AgentThread,
    AgentThreadDetail,
} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {
    archiveHarnessThread,
    cancelAgentTurn,
    createHarnessThread,
    fetchHarnessSecretKeys,
    fetchHarnessThreadDetail,
    handleAgentConversationUpdatedEvent,
    handleAgentPostUpdateEvent,
    openAgentThread,
    recreateHarnessEnvironment,
    respondHarnessRuntimeRequest,
    steerAgentThread,
    syncHarnessSecrets,
    unarchiveHarnessThread,
} from 'actions/agent_harness';
import {loadIfNecessaryAndSwitchToChannelById} from 'actions/views/channel';
import {selectPostById} from 'actions/views/rhs';

import {ActionTypes} from 'utils/constants';

jest.mock('actions/views/channel', () => ({
    loadIfNecessaryAndSwitchToChannelById: jest.fn(() => () => Promise.resolve({data: true})),
}));

jest.mock('actions/views/rhs', () => ({
    selectPostById: jest.fn(() => () => Promise.resolve({data: true})),
}));

describe('actions/agent_harness', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('handleAgentPostUpdateEvent is a no-op when EnableAgentHarness is false', () => {
        const dispatch = jest.fn();
        const getState = jest.fn().mockReturnValue({
            entities: {general: {config: {EnableAgentHarness: 'false'}}},
        });

        handleAgentPostUpdateEvent({post_id: 'p1', next: 'hi'})(dispatch, getState as any, undefined);
        expect(dispatch).not.toHaveBeenCalled();

        getState.mockReturnValue({
            entities: {general: {config: {EnableAgentHarness: 'true'}}},
        });
        handleAgentPostUpdateEvent({post_id: 'p1', next: 'hi'})(dispatch, getState as any, undefined);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'p1', next: 'hi'},
        });
    });

    test('recreateHarnessEnvironment deletes then provisions a fresh environment', async () => {
        const freshEnv = {id: 'env_new', status: 'provisioning'} as AgentEnvironment;
        const delSpy = jest.spyOn(Client4, 'deleteHarnessEnvironment').mockResolvedValue(undefined);
        const getSpy = jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(freshEnv);
        const dispatch = jest.fn();

        const res = await recreateHarnessEnvironment()(dispatch, jest.fn() as any, undefined);
        expect(res.data).toEqual(freshEnv);
        expect(delSpy).toHaveBeenCalledTimes(1);
        expect(getSpy).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledWith({type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_DELETED});
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
            data: freshEnv,
        });
    });

    test('fetchHarnessSecretKeys marks unsupported on 501 and syncHarnessSecrets returns key names only', async () => {
        const dispatch = jest.fn();
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockRejectedValueOnce({status_code: 501});

        await fetchHarnessSecretKeys()(dispatch, jest.fn() as any, undefined);
        expect(dispatch).toHaveBeenCalledWith({type: ActionTypes.AGENT_HARNESS_SECRETS_UNSUPPORTED});

        const templates = [{key: 'TOOL_USER', label: 'Login', required: true, sensitive: false}];
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockResolvedValueOnce({keys: ['TOOL_USER'], templates, shared_env_keys: ['TOOL_URL']});
        await fetchHarnessSecretKeys()(dispatch, jest.fn() as any, undefined);
        expect(dispatch).toHaveBeenCalledWith({type: ActionTypes.AGENT_HARNESS_SECRET_KEYS_RECEIVED, data: ['TOOL_USER']});
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_SECRET_TEMPLATES_RECEIVED,
            data: {templates, shared_env_keys: ['TOOL_URL']},
        });

        jest.spyOn(Client4, 'syncHarnessEnvironmentSecrets').mockResolvedValueOnce({keys: ['ANTHROPIC_API_KEY']});
        const res = await syncHarnessSecrets({ANTHROPIC_API_KEY: 'sk-ant-secret'}, [])(dispatch, jest.fn() as any, undefined);
        expect(res.data).toEqual(['ANTHROPIC_API_KEY']);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_SECRET_KEYS_RECEIVED,
            data: ['ANTHROPIC_API_KEY'],
        });
    });

    test('respondHarnessRuntimeRequest dispatches resolved request', async () => {
        const resolved = {id: 'req1', run_id: 'run1', status: 'approved'} as AgentRuntimeRequest;
        const spy = jest.spyOn(Client4, 'respondHarnessRuntimeRequest').mockResolvedValue(resolved);
        const dispatch = jest.fn();

        const res = await respondHarnessRuntimeRequest('req1', 'approved', {decision: 'accept'})(dispatch, jest.fn() as any, undefined);
        expect(spy).toHaveBeenCalledWith('req1', 'approved', {decision: 'accept'});
        expect(res.data).toEqual(resolved);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: resolved,
        });
    });

    test('cancelAgentTurn prefers targeted stopAgentPost and falls back to interruptHarnessThread', async () => {
        const stopSpy = jest.spyOn(Client4, 'stopAgentPost').mockRejectedValueOnce(new Error('not found'));
        const intSpy = jest.spyOn(Client4, 'interruptHarnessThread').mockResolvedValueOnce(undefined);

        const res = await cancelAgentTurn('post1', 'th1')(jest.fn(), jest.fn() as any, undefined);
        expect(res.data).toBe(true);
        expect(stopSpy).toHaveBeenCalledWith('post1');
        expect(intSpy).toHaveBeenCalledWith('th1');
    });

    test('createHarnessThread, archiveHarnessThread, unarchiveHarnessThread dispatch thread updates', async () => {
        const created = {id: 'th_new', channel_id: 'ch1', root_post_id: 'rp1', archived_at: 0} as AgentThread;
        const archived = {...created, archived_at: 1000};
        const unarchived = {...created, archived_at: 0};

        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(created);
        const archiveSpy = jest.spyOn(Client4, 'archiveHarnessThread').mockResolvedValue(archived);
        const unarchiveSpy = jest.spyOn(Client4, 'unarchiveHarnessThread').mockResolvedValue(unarchived);
        const dispatch = jest.fn();

        const createRes = await createHarnessThread({driver_kind: 'codex', initial_prompt: 'Hello'})(dispatch, jest.fn() as any, undefined);
        expect(createSpy).toHaveBeenCalledWith({driver_kind: 'codex', initial_prompt: 'Hello'});
        expect(createRes.data).toEqual(created);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread: created, action: 'created'},
        });

        const archRes = await archiveHarnessThread('th_new')(dispatch, jest.fn() as any, undefined);
        expect(archiveSpy).toHaveBeenCalledWith('th_new');
        expect(archRes.data).toEqual(archived);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread: archived, action: 'archived'},
        });

        const unarchRes = await unarchiveHarnessThread('th_new')(dispatch, jest.fn() as any, undefined);
        expect(unarchiveSpy).toHaveBeenCalledWith('th_new');
        expect(unarchRes.data).toEqual(unarchived);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread: unarchived, action: 'unarchived'},
        });
    });

    test('fetchHarnessThreadDetail and steerAgentThread call corresponding Client4 endpoints', async () => {
        const detail = {
            thread: {id: 'th1'} as AgentThread,
            runs: [],
            pending_requests: [],
        } as AgentThreadDetail;
        const getSpy = jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue(detail);
        const steerSpy = jest.spyOn(Client4, 'steerHarnessThread').mockResolvedValue(undefined);
        const dispatch = jest.fn();

        const getState = jest.fn().mockReturnValue({
            views: {
                agentHarness: {
                    runtimeRequestsById: {
                        req_1: {
                            id: 'req_1',
                            agent_thread_id: 'th1',
                            status: 'pending',
                        },
                        req_other: {
                            id: 'req_other',
                            agent_thread_id: 'th2',
                            status: 'pending',
                        },
                    },
                },
            },
        });

        const detailRes = await fetchHarnessThreadDetail('th1')(dispatch, getState as any, undefined);
        expect(getSpy).toHaveBeenCalledWith('th1');
        expect(detailRes.data).toEqual(detail);
        expect(dispatch).toHaveBeenCalledWith({
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            data: detail,
            reconcilePendingIds: ['req_1'],
            fetchSeq: expect.any(Number),
        });

        const steerRes = await steerAgentThread('th1', 'Focus on tests')(dispatch, jest.fn() as any, undefined);
        expect(steerSpy).toHaveBeenCalledWith('th1', 'Focus on tests');
        expect(steerRes.data).toBe(true);
    });

    test('handleAgentConversationUpdatedEvent is gated behind EnableAgentHarness', () => {
        const dispatch = jest.fn();
        const getState = jest.fn().mockReturnValue({
            entities: {general: {config: {EnableAgentHarness: 'false'}}},
        });

        handleAgentConversationUpdatedEvent({conversation_id: 'th1'})(dispatch, getState as any, undefined);
        expect(dispatch).not.toHaveBeenCalled();

        getState.mockReturnValue({
            entities: {general: {config: {EnableAgentHarness: 'true'}}},
        });
        handleAgentConversationUpdatedEvent({conversation_id: 'th1'})(dispatch, getState as any, undefined);
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    test('openAgentThread switches to channel and selects root post', async () => {
        const dispatch = jest.fn((action: any) => (typeof action === 'function' ? action() : action));
        const thread = {id: 'th1', channel_id: 'ch_dm', root_post_id: 'post_root'} as AgentThread;

        const res = await openAgentThread(thread)(dispatch as any, jest.fn() as any, undefined);
        expect(res.data).toBe(true);
        expect(loadIfNecessaryAndSwitchToChannelById).toHaveBeenCalledWith('ch_dm');
        expect(selectPostById).toHaveBeenCalledWith('post_root');
    });
});
