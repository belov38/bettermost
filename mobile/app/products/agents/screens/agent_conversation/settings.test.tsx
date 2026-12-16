// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import {fetchHarnessProviders, lookupHarnessThread, updateHarnessThread} from '@agents/actions/remote/harness';
import harnessStore from '@agents/store/harness_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import ConversationSettings, {getThreadProvider} from './settings';

import type {AgentProviderInstance, AgentRun, AgentRuntimeMode, AgentThread, AgentThreadDetail} from '@agents/types';

const SERVER = 'https://settings.invalid';

jest.mock('@context/server', () => ({useServerUrl: () => SERVER}));
jest.mock('@agents/actions/remote/harness', () => ({
    fetchHarnessProviders: jest.fn().mockResolvedValue({}),
    lookupHarnessThread: jest.fn(),
    updateHarnessThread: jest.fn(),
}));

const provider = {
    id: 'account',
    driver_kind: 'codex',
    display_name: 'Finance',
    enabled: true,
    status: 'ready',
    auth_status: 'authenticated',
    capabilities: {runtime_modes: ['approval-required', 'full-access']},
    models: [{id: 'model', display_name: 'Finance model'}],
} as AgentProviderInstance;

const original = {
    id: 'chat',
    provider_instance_id: provider.id,
    driver_kind: provider.driver_kind,
    title: 'Invoices',
    model: 'model',
    root_post_id: 'root',
    channel_id: 'private',
    owner_user_id: 'user',
    runtime_mode: 'full-access',
} as AgentThread;

const details: AgentThreadDetail = {thread: original, runs: [], pending_requests: []};
const close = jest.fn();

function render(thread = original) {
    return renderWithIntlAndTheme(
        <ConversationSettings
            thread={thread}
            onCancel={close}
        />,
    );
}

async function waitUntilEditable() {
    await waitFor(() => expect(screen.getByTestId('agent_threads_list.options.title')).toBeEnabled());
    expect(screen.queryByTestId('agents.chat_options.notice')).toBeNull();
}

describe('existing agent chat settings', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER);
        harnessStore.setProviders(SERVER, [provider]);
        jest.mocked(lookupHarnessThread).mockResolvedValue(details);
        jest.mocked(updateHarnessThread).mockImplementation(async (_server, _id, patch) => ({data: {...original, ...patch}}));
    });

    it('switches an idle chat back to approval without sending the model, title or folder', async () => {
        const {getByText, getByTestId, queryByTestId} = render();
        await waitUntilEditable();
        expect(getByText('Changes apply to future requests in this chat.')).toBeVisible();
        expect(getByTestId('agent_threads_list.mode.full-access')).toBeChecked();
        expect(queryByTestId('agent_threads_list.options.cwd')).toBeNull();
        expect(getByTestId('agent_threads_list.options.done')).toBeDisabled();
        fireEvent.press(getByTestId('agent_threads_list.mode.approval-required'));
        fireEvent.press(getByTestId('agent_threads_list.options.done'));
        await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(updateHarnessThread).toHaveBeenCalledWith(SERVER, 'chat', {runtime_mode: 'approval-required'});
        expect(lookupHarnessThread).toHaveBeenCalledTimes(2);
    });

    it.each<AgentRuntimeMode | undefined>(['auto', 'auto-accept-edits', 'full-access', undefined])('preserves %s permissions on rename', async (mode) => {
        const thread = {...original, runtime_mode: mode};
        jest.mocked(lookupHarnessThread).mockResolvedValue({...details, thread});
        const {getByTestId} = render(thread);
        await waitUntilEditable();
        fireEvent.changeText(getByTestId('agent_threads_list.options.title'), 'December');
        fireEvent.press(getByTestId('agent_threads_list.options.done'));
        await waitFor(() => expect(updateHarnessThread).toHaveBeenCalledWith(SERVER, 'chat', {title: 'December'}));
    });

    it('keeps the proposed selection on save failure and retries only on demand', async () => {
        jest.mocked(updateHarnessThread).mockResolvedValueOnce({error: 'private server details'});
        const {findByText, getByTestId, queryByText} = render();
        await waitUntilEditable();
        fireEvent.press(getByTestId('agent_threads_list.mode.approval-required'));
        fireEvent.press(getByTestId('agent_threads_list.options.done'));
        expect(await findByText('Couldn’t save your changes. Try again.')).toBeVisible();
        expect(queryByText('private server details')).toBeNull();
        expect(getByTestId('agent_threads_list.mode.approval-required')).toBeChecked();
        expect(close).not.toHaveBeenCalled();
        fireEvent.press(getByTestId('agent_threads_list.options.done'));
        await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(updateHarnessThread).toHaveBeenCalledTimes(2);
    });

    it('does not report success if the server returns a different permission setting', async () => {
        jest.mocked(updateHarnessThread).mockResolvedValueOnce({data: original});
        const {getByTestId, findByText} = render();
        await waitUntilEditable();
        fireEvent.press(getByTestId('agent_threads_list.mode.approval-required'));
        fireEvent.press(getByTestId('agent_threads_list.options.done'));
        expect(await findByText(/This chat has changed/)).toBeVisible();
        expect(close).not.toHaveBeenCalled();
    });

    it('keeps cached permissions disabled if the server cannot confirm the current account', async () => {
        jest.mocked(fetchHarnessProviders).mockResolvedValueOnce({error: 'Offline'});
        const {getByTestId, findByText, getByText} = render();
        expect(await findByText(/Couldn’t check the current chat settings/)).toBeVisible();
        expect(getByTestId('agent_threads_list.mode.approval-required')).toBeDisabled();
        fireEvent.press(getByText('Check again'));
        await waitUntilEditable();
        expect(getByTestId('agent_threads_list.mode.approval-required')).toBeEnabled();
    });

    it('unlocks a finished task after reconnect even if the completion event was missed', async () => {
        const run = {id: 'task', status: 'running', agent_thread_id: original.id} as AgentRun;
        harnessStore.setRunDetail(SERVER, {run, items: [], requests: []});
        jest.mocked(lookupHarnessThread).mockResolvedValue({...details, runs: [{...run, status: 'completed'}]});
        const {getByTestId} = render();
        await waitUntilEditable();
        expect(getByTestId('agent_threads_list.mode.approval-required')).toBeEnabled();
        expect(harnessStore.getState(SERVER).runDetailsByRunId.task.run.status).toBe('completed');
    });

    it('disables all changes for an active run until it ends', async () => {
        jest.mocked(lookupHarnessThread).mockResolvedValueOnce({...details, runs: [{status: 'running'} as AgentRun]});
        const {findByText, getByTestId, getByText} = render();
        expect(await findByText(/when the current task finishes/)).toBeVisible();
        expect(getByTestId('agent_threads_list.mode.approval-required')).toBeDisabled();
        expect(getByTestId('agent_threads_list.options.title')).toBeDisabled();
        expect(getByTestId('agent_threads_list.options.done')).toBeDisabled();
        fireEvent.press(getByText('Check again'));
        await waitUntilEditable();
        expect(getByTestId('agent_threads_list.mode.approval-required')).toBeEnabled();
        expect(updateHarnessThread).not.toHaveBeenCalled();
    });

    it.each([
        {...details, runs: [{status: 'waiting_approval'} as AgentRun]},
        {...details, thread: {...original, runtime_mode: 'approval-required' as const}},
        {...details, thread: {...original, owner_user_id: 'other'}},
        undefined,
    ])('does not overwrite a running, modified or inaccessible chat after opening', async (after) => {
        const {getByTestId} = render();
        await waitUntilEditable();
        jest.mocked(lookupHarnessThread).mockResolvedValueOnce(after);
        fireEvent.changeText(getByTestId('agent_threads_list.options.title'), 'December');
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.options.done'));
        });
        expect(getByTestId('agents.chat_options.notice')).toBeVisible();
        expect(getByTestId('agent_threads_list.options.done')).toBeDisabled();
        expect(updateHarnessThread).not.toHaveBeenCalled();
    });

    it('does not substitute an agent based on driver alone after a linked account disappears', () => {
        const another = {...provider, id: 'another'};
        expect(getThreadProvider(original, [another])).toBeUndefined();
        expect(getThreadProvider({...original, provider_instance_id: ''}, [provider, another])).toBeUndefined();
        expect(getThreadProvider(original, [another, provider])).toBe(provider);
    });
});
