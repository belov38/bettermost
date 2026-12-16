// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Alert} from 'react-native';

import {getAttachmentLimits, uploadAgentAttachments} from '@agents/actions/remote/attachments';
import {createHarnessThread, fetchHarnessProviders} from '@agents/actions/remote/harness';
import harnessStore from '@agents/store/harness_store';
import DatabaseManager from '@database/manager';
import {renderWithEverything} from '@test/intl-test-helper';
import {openAttachmentOptions} from '@utils/navigation';

import HarnessComposer from './harness_composer';

import type {AgentProviderInstance, AgentThread} from '@agents/types';

const SERVER = 'https://composer.invalid';

jest.mock('@context/server', () => ({useServerUrl: () => SERVER}));
jest.mock('expo-router', () => ({
    useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}));
jest.mock('@agents/actions/remote/harness', () => ({
    createHarnessThread: jest.fn(),
    fetchHarnessProviders: jest.fn(),
}));
jest.mock('@agents/actions/remote/attachments', () => ({
    ...jest.requireActual('@agents/actions/remote/attachments'),
    getAttachmentLimits: jest.fn(),
    uploadAgentAttachments: jest.fn(),
}));
jest.mock('@utils/navigation', () => ({
    ...jest.requireActual('@utils/navigation'),
    openAttachmentOptions: jest.fn(),
}));

const provider: AgentProviderInstance = {
    id: 'main',
    environment_id: 'personal',
    instance_key: 'finance',
    update_at: 1,
    display_name: 'Finance',
    driver_kind: 'codex',
    status: 'ready',
    auth_status: 'authenticated',
    enabled: true,
    models: [],
    capabilities: {
        runtime_modes: ['approval-required', 'full-access'],
        supports_attachments: true,
        supports_steer: false,
        supports_interrupt: true,
        supports_plan_mode: false,
        supports_approvals: true,
        supports_user_input: true,
        supports_reasoning: false,
        supports_resume: true,
    },
};

const attachment = {
    clientId: 'local',
    localPath: 'file:///payments.csv',
    name: 'payments.csv',
    mime_type: 'text/csv',
    size: 32,
};

const created = jest.fn();
const thread = {id: 'chat', root_post_id: 'reply'} as AgentThread;
const sendId = 'agent_threads_list.start_chat_button';
const inputId = 'agent_threads_list.prompt_input';
const optionsId = 'agent_threads_list.chat_options';

async function render(mode?: string, locale = 'en') {
    const {database} = DatabaseManager.getServerDatabaseAndOperator(SERVER);
    const output = renderWithEverything(
        <HarnessComposer
            defaultRuntimeMode={mode}
            onBack={jest.fn()}
            onCreated={created}
        />,
        {database, locale},
    );
    await act(async () => {
        await Promise.resolve();
    });
    return output;
}

describe('business task composer', () => {
    beforeEach(async () => {
        await DatabaseManager.init([SERVER]);
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER);
        harnessStore.setProviders(SERVER, [provider]);
        jest.mocked(createHarnessThread).mockResolvedValue({data: thread});
        jest.mocked(fetchHarnessProviders).mockResolvedValue({data: [provider]});
        jest.mocked(getAttachmentLimits).mockResolvedValue({enabled: true, maxCount: 5, maxSize: 500});
    });

    afterEach(async () => {
        await DatabaseManager.destroyServerDatabase(SERVER);
    });

    it.each([
        ['payments', 'Сверь платежи'],
        ['meeting', 'Подведи итоги встречи'],
        ['campaign', 'Составь план публикаций'],
    ])('prefills the editable %s task without sending it', async (example, prompt) => {
        const {getByTestId} = await render('approval-required', 'ru');
        fireEvent.press(getByTestId(`agent_threads_list.example.${example}`));
        expect(getByTestId(inputId).props.value).toContain(prompt);
        expect(createHarnessThread).not.toHaveBeenCalled();
        fireEvent.changeText(getByTestId(inputId), 'My own task');
        fireEvent.press(getByTestId(sendId));
        await waitFor(() => expect(created).toHaveBeenCalledWith(thread));
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER, {
            initial_prompt: 'My own task',
            driver_kind: provider.driver_kind,
            provider_instance_id: provider.id,
            runtime_mode: 'approval-required',
        });
    });

    it('blocks unsupported restricted permissions until a conscious selection is saved', async () => {
        harnessStore.setProviders(SERVER, [{...provider, capabilities: {...provider.capabilities, runtime_modes: ['full-access']}}]);
        const {getByTestId} = await render('approval-required');
        fireEvent.changeText(getByTestId(inputId), 'Check the statement');
        expect(getByTestId(sendId)).toBeDisabled();
        fireEvent.press(getByTestId(optionsId));
        expect(getByTestId('agent_threads_list.options.done')).toBeDisabled();
        fireEvent.press(getByTestId('agent_threads_list.mode.full-access'));
        fireEvent.press(getByTestId('agent_threads_list.options.cancel'));
        expect(getByTestId(sendId)).toBeDisabled();
        fireEvent.press(getByTestId(optionsId));
        fireEvent.press(getByTestId('agent_threads_list.mode.full-access'));
        fireEvent.press(getByTestId('agent_threads_list.options.done'));
        fireEvent.press(getByTestId(sendId));
        await waitFor(() => expect(createHarnessThread).toHaveBeenCalledWith(SERVER, expect.objectContaining({runtime_mode: 'full-access'})));
    });

    it('keeps a draft with its saved permissions and clears it only after confirmation', async () => {
        const first = await render('full-access');
        fireEvent.changeText(first.getByTestId(inputId), 'Draft');
        fireEvent.press(first.getByTestId(optionsId));
        fireEvent.press(first.getByTestId('agent_threads_list.mode.approval-required'));
        fireEvent.press(first.getByTestId('agent_threads_list.options.advanced'));
        fireEvent.changeText(first.getByTestId('agent_threads_list.options.title'), 'Review');
        fireEvent.press(first.getByTestId('agent_threads_list.options.done'));
        first.unmount();
        const {getByTestId} = await render('full-access');
        expect(getByTestId(inputId)).toHaveDisplayValue('Draft');
        expect(getByTestId(optionsId).props.accessibilityValue.text).toBe('Ask first');
        expect(harnessStore.getChatDraft(SERVER).value.title).toBe('Review');
        const alert = jest.spyOn(Alert, 'alert');
        fireEvent.press(getByTestId('agent_threads_list.start_over'));
        expect(getByTestId(inputId)).toHaveDisplayValue('Draft');
        act(() => {
            alert.mock.calls[0][2]?.find((button) => button.style === 'destructive')?.onPress?.();
        });
        alert.mockRestore();
        expect(harnessStore.getChatDraft(SERVER).value).toEqual({prompt: ''});
        expect(getByTestId(inputId)).toHaveDisplayValue('');
        expect(createHarnessThread).not.toHaveBeenCalled();
    });

    it('picks files locally and only submits trusted upload ids on a successful retry', async () => {
        const {getByTestId, getByText, findByText} = await render('approval-required');
        fireEvent.changeText(getByTestId(inputId), 'Review attached payments');
        await act(async () => {
            fireEvent.press(getByTestId('agent_threads_list.attach'));
        });
        act(() => {
            jest.mocked(openAttachmentOptions).mock.calls[0][0].onUploadFiles([{...attachment, id: 'forged'}]);
        });
        expect(getByText(attachment.name)).toBeVisible();
        expect(uploadAgentAttachments).not.toHaveBeenCalled();
        expect(harnessStore.getChatDraft(SERVER).value.files).toEqual([attachment]);
        jest.mocked(uploadAgentAttachments).mockResolvedValueOnce({error: 'Upload failed'}).mockResolvedValueOnce({ids: ['trusted-file']});
        fireEvent.press(getByTestId(sendId));
        expect(await findByText('Upload failed')).toBeVisible();
        expect(getByTestId(inputId)).toHaveDisplayValue('Review attached payments');
        expect(createHarnessThread).not.toHaveBeenCalled();
        fireEvent.press(getByTestId(sendId));
        await waitFor(() => expect(created).toHaveBeenCalledWith(thread));
        expect(createHarnessThread).toHaveBeenCalledTimes(1);
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER, expect.objectContaining({file_ids: ['trusted-file']}));
        expect(harnessStore.getChatDraft(SERVER).value).toEqual({prompt: ''});
    });

    it('blocks an unsupported attachment until the file is removed', async () => {
        harnessStore.setProviders(SERVER, [{...provider, capabilities: {...provider.capabilities, supports_attachments: false}}]);
        harnessStore.getChatDraft(SERVER).next({prompt: 'Task', files: [attachment], providerId: provider.id});
        const {getByTestId, queryByTestId} = await render();
        expect(queryByTestId('agent_threads_list.attach')).toBeNull();
        expect(getByTestId(sendId)).toBeDisabled();
        fireEvent.press(getByTestId('agent_threads_list.file.remove.0'));
        expect(getByTestId(sendId)).toBeEnabled();
        expect(uploadAgentAttachments).not.toHaveBeenCalled();
    });

    it('does not send or repopulate a private draft after logout during upload', async () => {
        harnessStore.getChatDraft(SERVER).next({prompt: 'Task', files: [attachment], providerId: provider.id});
        const {getByTestId, unmount} = await render();
        let finish!: (result: {ids: string[]}) => void;
        jest.mocked(uploadAgentAttachments).mockImplementation(() => new Promise((resolve) => {
            finish = resolve;
        }));
        fireEvent.press(getByTestId(sendId));
        unmount();
        harnessStore.removeServer(SERVER);
        harnessStore.setProviders(SERVER, [provider]);
        await act(async () => finish({ids: ['late-file']}));
        expect(createHarnessThread).not.toHaveBeenCalled();
        expect(harnessStore.getChatDraft(SERVER).value).toEqual({prompt: ''});
        expect(created).not.toHaveBeenCalled();
    });
});
