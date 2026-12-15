// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import harnessStore from '@agents/store/harness_store';
import NetworkManager from '@managers/network_manager';

import {
    archiveHarnessThread,
    cancelHarnessTurn,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessRunDetail,
    fetchHarnessSecretKeys,
    fetchHarnessThreads,
    recreateHarnessEnvironment,
    respondHarnessRuntimeRequest,
    syncHarnessSecrets,
    unarchiveHarnessThread,
} from './harness';

const SERVER_URL = 'https://test.mattermost.com';

const mockClient = {
    getHarnessEnvironment: jest.fn(),
    deleteHarnessEnvironment: jest.fn(),
    syncHarnessEnvironmentSecrets: jest.fn(),
    listHarnessProviders: jest.fn(),
    listHarnessThreads: jest.fn(),
    getHarnessThread: jest.fn(),
    getHarnessRun: jest.fn(),
    archiveHarnessThread: jest.fn(),
    unarchiveHarnessThread: jest.fn(),
    interruptHarnessThread: jest.fn(),
    stopGeneration: jest.fn(),
    respondHarnessRuntimeRequest: jest.fn(),
};

jest.mock('@managers/network_manager', () => ({
    __esModule: true,
    default: {
        getClient: jest.fn(() => mockClient),
    },
}));

describe('harness remote actions', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        harnessStore.removeServer(SERVER_URL);
        (NetworkManager.getClient as jest.Mock).mockReturnValue(mockClient);
    });

    it('discards run details after logout even when the same server is opened again', async () => {
        mockClient.getHarnessRun.mockResolvedValueOnce({
            run: {id: 'run'},
            requests: [{id: 'approval', run_id: 'run', status: 'pending'}],
        });
        const pending = fetchHarnessRunDetail(SERVER_URL, 'run');
        harnessStore.removeServer(SERVER_URL);
        harnessStore.observeState(SERVER_URL);
        expect((await pending).data).toBeUndefined();
        expect(harnessStore.getState(SERVER_URL).runDetailsByRunId).toEqual({});
        expect(harnessStore.getState(SERVER_URL).runtimeRequestsById).toEqual({});
    });

    it.each([true, false])('preserves a confirmed archive change during refresh (archived=%s)', async (archived) => {
        const original = {id: 'chat', archived_at: archived ? 10 : 0, update_at: 10};
        const updated = {...original, archived_at: archived ? 0 : 20, update_at: 20};
        let finish!: () => void;
        mockClient.listHarnessThreads.mockImplementationOnce(() => new Promise((resolve) => {
            finish = () => resolve([original, {...original, id: 'other'}]);
        }));
        const refresh = fetchHarnessThreads(SERVER_URL, archived);
        if (archived) {
            mockClient.unarchiveHarnessThread.mockResolvedValueOnce(updated);
            await unarchiveHarnessThread(SERVER_URL, original.id);
        } else {
            mockClient.archiveHarnessThread.mockResolvedValueOnce(updated);
            await archiveHarnessThread(SERVER_URL, original.id);
        }
        finish();
        await refresh;
        const {threadsById} = harnessStore.getState(SERVER_URL);
        expect(threadsById.chat).toEqual(updated);
        expect(threadsById.other.id).toBe('other');
    });

    it('moves a partially archived chat out of Active while reporting the cleanup failure', async () => {
        const active = {id: 'chat', archived_at: 0, update_at: 10};
        const archived = {...active, archived_at: 20, update_at: 20};
        mockClient.listHarnessThreads.mockResolvedValueOnce([active]);
        await fetchHarnessThreads(SERVER_URL);
        mockClient.archiveHarnessThread.mockRejectedValueOnce(new Error('Run cleanup failed'));
        mockClient.getHarnessThread.mockResolvedValueOnce({thread: archived});

        const result = await archiveHarnessThread(SERVER_URL, active.id);

        expect(result).toEqual({error: 'Run cleanup failed'});
        expect(mockClient.archiveHarnessThread).toHaveBeenCalledTimes(1);
        expect(mockClient.getHarnessThread).toHaveBeenCalledWith(active.id);
        expect(harnessStore.getState(SERVER_URL).threadsById.chat).toEqual(archived);
    });

    it('checks the archive list when the detail request cannot read the runs either', async () => {
        const archived = {id: 'chat', archived_at: 20, update_at: 20};
        mockClient.archiveHarnessThread.mockRejectedValueOnce(new Error('Cannot cancel runs'));
        mockClient.getHarnessThread.mockRejectedValueOnce(new Error('Cannot list runs'));
        mockClient.listHarnessThreads.mockResolvedValueOnce([archived]);

        const result = await archiveHarnessThread(SERVER_URL, archived.id);

        expect(result).toEqual({error: 'Cannot cancel runs'});
        expect(mockClient.listHarnessThreads).toHaveBeenCalledWith(true, 0, 60);
        expect(harnessStore.getState(SERVER_URL).threadsById.chat).toEqual(archived);
    });

    it('keeps the last confirmed state and original error when reconciliation is offline', async () => {
        const active = {id: 'chat', archived_at: 0, update_at: 10};
        mockClient.listHarnessThreads.mockResolvedValueOnce([active]);
        await fetchHarnessThreads(SERVER_URL);
        mockClient.archiveHarnessThread.mockRejectedValueOnce(new Error('Archive failed'));
        mockClient.getHarnessThread.mockRejectedValueOnce(new Error('Offline'));
        mockClient.listHarnessThreads.mockRejectedValueOnce(new Error('Offline'));

        const result = await archiveHarnessThread(SERVER_URL, active.id);

        expect(result).toEqual({error: 'Archive failed'});
        expect(harnessStore.getState(SERVER_URL).threadsById.chat).toEqual(active);
    });

    it('ignores a stale recovery read when a newer archive snapshot follows a lost restore response', async () => {
        const restored = {id: 'chat', archived_at: 0, update_at: 20};
        const archived = {...restored, archived_at: 30, update_at: 30};
        mockClient.unarchiveHarnessThread.mockRejectedValueOnce(new Error('Timeout'));
        mockClient.getHarnessThread.mockImplementationOnce(async () => {
            mockClient.listHarnessThreads.mockResolvedValueOnce([archived]);
            await fetchHarnessThreads(SERVER_URL, true);
            return {thread: restored};
        });

        const result = await unarchiveHarnessThread(SERVER_URL, restored.id);

        expect(result).toEqual({error: 'Timeout'});
        expect(mockClient.unarchiveHarnessThread).toHaveBeenCalledTimes(1);
        expect(harnessStore.getState(SERVER_URL).threadsById.chat).toEqual(archived);
    });

    it('fetchHarnessEnvironment stores environment on success', async () => {
        mockClient.getHarnessEnvironment.mockResolvedValue({id: 'env1', status: 'ready'});

        const res = await fetchHarnessEnvironment(SERVER_URL);

        expect(res.data).toEqual({id: 'env1', status: 'ready'});
        expect(harnessStore.getState(SERVER_URL).environment?.id).toBe('env1');
    });

    it('recreateHarnessEnvironment deletes then provisions a fresh environment', async () => {
        mockClient.deleteHarnessEnvironment.mockResolvedValue(undefined);
        mockClient.getHarnessEnvironment.mockResolvedValue({id: 'env2', status: 'provisioning'});

        const res = await recreateHarnessEnvironment(SERVER_URL);

        expect(mockClient.deleteHarnessEnvironment).toHaveBeenCalledTimes(1);
        expect(mockClient.getHarnessEnvironment).toHaveBeenCalledTimes(1);
        expect(res.data?.id).toBe('env2');
        expect(harnessStore.getState(SERVER_URL).environment?.id).toBe('env2');
    });

    it('fetchHarnessSecretKeys handles 501 external runner gracefully without error', async () => {
        mockClient.syncHarnessEnvironmentSecrets.mockRejectedValue({
            status_code: 501,
            server_error_id: 'api.agent_harness.secrets_not_supported.app_error',
            message: 'Secrets not supported',
        });

        const res = await fetchHarnessSecretKeys(SERVER_URL);

        expect(res.error).toBeUndefined();
        expect(res.unsupported).toBe(true);
        expect(res.data).toEqual([]);
        expect(harnessStore.getState(SERVER_URL).secretsSupported).toBe(false);
    });

    it('syncHarnessSecrets stores returned key names and never exposes values', async () => {
        mockClient.syncHarnessEnvironmentSecrets.mockResolvedValue({keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']});

        const res = await syncHarnessSecrets(SERVER_URL, {OPENAI_API_KEY: 'sk-secret'}, []);

        expect(res.data).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
        expect(harnessStore.getState(SERVER_URL).secretKeys).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    });

    it('fetchHarnessProviders populates providers in store', async () => {
        mockClient.listHarnessProviders.mockResolvedValue([{id: 'p1', driver_kind: 'codex'}]);

        const res = await fetchHarnessProviders(SERVER_URL);

        expect(res.data).toHaveLength(1);
        expect(harnessStore.getState(SERVER_URL).providers).toHaveLength(1);
    });

    it('respondHarnessRuntimeRequest updates store with resolved request', async () => {
        const resolved = {id: 'req1', run_id: 'run1', agent_thread_id: 'th1', kind: 'approval', status: 'approved', create_at: 1, resolved_at: 2};
        mockClient.respondHarnessRuntimeRequest.mockResolvedValue(resolved);

        const res = await respondHarnessRuntimeRequest(SERVER_URL, 'req1', 'approved', {decision: 'accept'});

        expect(res.data).toEqual(resolved);
        expect(harnessStore.getState(SERVER_URL).runtimeRequestsById.req1?.status).toBe('approved');
    });

    it('cancelHarnessTurn interrupts thread and falls back to stopGeneration on error', async () => {
        mockClient.interruptHarnessThread.mockResolvedValueOnce(undefined);
        const ok = await cancelHarnessTurn(SERVER_URL, 'post1', 'th1');
        expect(ok.data).toBe(true);
        expect(mockClient.interruptHarnessThread).toHaveBeenCalledWith('th1');
        expect(mockClient.stopGeneration).not.toHaveBeenCalled();

        mockClient.interruptHarnessThread.mockRejectedValueOnce(new Error('unavailable'));
        mockClient.stopGeneration.mockResolvedValueOnce(undefined);
        const fallback = await cancelHarnessTurn(SERVER_URL, 'post1', 'th1');
        expect(fallback.data).toBe(true);
        expect(mockClient.stopGeneration).toHaveBeenCalledWith('post1');
    });
});
