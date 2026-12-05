// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentEnvironment, AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {
    cancelAgentTurn,
    fetchHarnessSecretKeys,
    handleAgentPostUpdateEvent,
    recreateHarnessEnvironment,
    respondHarnessRuntimeRequest,
    syncHarnessSecrets,
} from 'actions/agent_harness';

import {ActionTypes} from 'utils/constants';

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
        jest.spyOn(Client4, 'syncHarnessEnvironmentSecrets').mockRejectedValueOnce({status_code: 501});

        await fetchHarnessSecretKeys()(dispatch, jest.fn() as any, undefined);
        expect(dispatch).toHaveBeenCalledWith({type: ActionTypes.AGENT_HARNESS_SECRETS_UNSUPPORTED});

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

    test('cancelAgentTurn calls interruptHarnessThread and falls back to stopAgentPost', async () => {
        const intSpy = jest.spyOn(Client4, 'interruptHarnessThread').mockRejectedValueOnce(new Error('not found'));
        const stopSpy = jest.spyOn(Client4, 'stopAgentPost').mockResolvedValueOnce(undefined);

        const res = await cancelAgentTurn('post1', 'th1')(jest.fn(), jest.fn() as any, undefined);
        expect(res.data).toBe(true);
        expect(intSpy).toHaveBeenCalledWith('th1');
        expect(stopSpy).toHaveBeenCalledWith('post1');
    });
});
