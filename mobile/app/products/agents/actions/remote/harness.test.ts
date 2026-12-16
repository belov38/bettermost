// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import harnessStore from '@agents/store/harness_store';
import NetworkManager from '@managers/network_manager';

import {
    archiveHarnessThread,
    cancelHarnessTurn,
    createHarnessThread,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessRunDetail,
    fetchHarnessSchedules,
    fetchHarnessSecretKeys,
    fetchHarnessThread,
    fetchHarnessThreads,
    lookupHarnessThread,
    recreateHarnessEnvironment,
    respondHarnessRuntimeRequest,
    syncHarnessSecrets,
    unarchiveHarnessThread,
    updateHarnessThread,
} from './harness';

const SERVER_URL = 'https://test.mattermost.com';

const mockClient = {
    getHarnessEnvironment: jest.fn(),
    deleteHarnessEnvironment: jest.fn(),
    getHarnessEnvironmentSecrets: jest.fn(),
    syncHarnessEnvironmentSecrets: jest.fn(),
    listHarnessProviders: jest.fn(),
    listHarnessThreads: jest.fn(),
    getHarnessThread: jest.fn(),
    getHarnessRun: jest.fn(),
    listHarnessSchedules: jest.fn(),
    createHarnessThread: jest.fn(),
    updateHarnessThread: jest.fn(),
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

    it('keeps private drafts, approvals, linked accounts and chats out of the next login on the same server', async () => {
        const thread = {id: 'previous', title: 'Invoices', owner_user_id: 'first'};
        const approval = {id: 'approval', run_id: 'run', status: 'pending'};
        mockClient.listHarnessThreads.mockResolvedValueOnce([thread]);
        mockClient.getHarnessThread.mockResolvedValue({thread, pending_requests: [approval]});
        mockClient.listHarnessProviders.mockResolvedValueOnce([{id: 'previous-account'}]);
        mockClient.createHarnessThread.mockResolvedValueOnce(thread);
        mockClient.updateHarnessThread.mockResolvedValueOnce(thread);
        mockClient.respondHarnessRuntimeRequest.mockResolvedValueOnce({...approval, status: 'approved'});
        mockClient.syncHarnessEnvironmentSecrets.mockResolvedValueOnce({keys: ['PRIVATE_KEY']});
        mockClient.getHarnessEnvironment.mockResolvedValueOnce({id: 'workspace'});

        const pending = Promise.all([
            fetchHarnessThreads(SERVER_URL),
            fetchHarnessThread(SERVER_URL, thread.id),
            fetchHarnessProviders(SERVER_URL),
            createHarnessThread(SERVER_URL),
            updateHarnessThread(SERVER_URL, thread.id, {title: 'Receivables'}),
            respondHarnessRuntimeRequest(SERVER_URL, approval.id, 'approved'),
            fetchHarnessSecretKeys(SERVER_URL),
            fetchHarnessEnvironment(SERVER_URL),
        ]);
        const lookup = lookupHarnessThread(SERVER_URL, thread.id);
        harnessStore.getChatDraft(SERVER_URL).next({prompt: 'Invoices'});
        harnessStore.removeServer(SERVER_URL);
        const freshSession = harnessStore.getState(SERVER_URL);
        expect(await lookup).toBeUndefined();
        expect((await pending).every((result) => !result.data)).toBe(true);
        expect(harnessStore.getState(SERVER_URL)).toBe(freshSession);
        expect(harnessStore.getChatDraft(SERVER_URL).value).toEqual({prompt: ''});
    });

    it('does not reuse outstanding schedule requests between accounts on the same server', async () => {
        mockClient.listHarnessSchedules.mockResolvedValueOnce([{id: 'previous'}]).mockResolvedValueOnce([{id: 'current'}]);
        const previous = fetchHarnessSchedules(SERVER_URL);
        harnessStore.removeServer(SERVER_URL);
        const current = fetchHarnessSchedules(SERVER_URL);
        expect((await previous).data).toBeUndefined();
        expect((await current).data).toEqual([{id: 'current'}]);
        expect(harnessStore.getState(SERVER_URL).schedulesById).toEqual({current: {id: 'current'}});
        expect(mockClient.listHarnessSchedules).toHaveBeenCalledTimes(2);
    });

    it('ignores late errors and does not repeat an interrupted archive or stop under another account', async () => {
        mockClient.listHarnessSchedules.mockRejectedValueOnce(new Error('Old account'));
        mockClient.archiveHarnessThread.mockRejectedValueOnce(new Error('Offline'));
        mockClient.interruptHarnessThread.mockRejectedValueOnce(new Error('Offline'));
        mockClient.syncHarnessEnvironmentSecrets.mockRejectedValueOnce({status_code: 501});
        const pending = Promise.all([
            fetchHarnessSchedules(SERVER_URL),
            archiveHarnessThread(SERVER_URL, 'previous'),
            cancelHarnessTurn(SERVER_URL, 'post', 'previous'),
            fetchHarnessSecretKeys(SERVER_URL),
        ]);
        harnessStore.removeServer(SERVER_URL);
        const freshSession = harnessStore.getState(SERVER_URL);
        await pending;
        expect(harnessStore.getState(SERVER_URL)).toBe(freshSession);
        expect(mockClient.getHarnessThread).not.toHaveBeenCalled();
        expect(mockClient.stopGeneration).not.toHaveBeenCalled();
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

    it('fetchHarnessSecretKeys stores keys, admin templates and shared env keys', async () => {
        const templates = [{key: 'TOOL_USER', label: 'Login', required: true, sensitive: false}];
        mockClient.getHarnessEnvironmentSecrets.mockResolvedValue({keys: ['TOOL_USER'], templates, shared_env_keys: ['TOOL_URL']});

        const res = await fetchHarnessSecretKeys(SERVER_URL);

        expect(res.data).toEqual(['TOOL_USER']);
        const state = harnessStore.getState(SERVER_URL);
        expect(state.secretKeys).toEqual(['TOOL_USER']);
        expect(state.secretTemplates).toEqual(templates);
        expect(state.sharedEnvKeys).toEqual(['TOOL_URL']);
        expect(mockClient.syncHarnessEnvironmentSecrets).not.toHaveBeenCalled();
    });

    it('fetchHarnessSecretKeys falls back to the key listing on servers without secret templates', async () => {
        mockClient.getHarnessEnvironmentSecrets.mockRejectedValue({status_code: 405});
        mockClient.syncHarnessEnvironmentSecrets.mockResolvedValue({keys: ['OPENAI_API_KEY']});

        const res = await fetchHarnessSecretKeys(SERVER_URL);

        expect(res.data).toEqual(['OPENAI_API_KEY']);
        expect(mockClient.syncHarnessEnvironmentSecrets).toHaveBeenCalledWith({}, []);
        expect(harnessStore.getState(SERVER_URL).secretTemplates).toEqual([]);
    });

    it('fetchHarnessSecretKeys handles 501 external runner gracefully without error', async () => {
        mockClient.getHarnessEnvironmentSecrets.mockRejectedValue({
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
