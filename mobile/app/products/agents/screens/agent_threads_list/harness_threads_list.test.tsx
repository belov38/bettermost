// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {
    createHarnessThread,
    fetchHarnessProviders,
    fetchHarnessThreads,
} from '@agents/actions/remote/harness';
import harnessStore from '@agents/store/harness_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import HarnessThreadsListView from './harness_threads_list';

import type {AgentThread} from '@agents/types';

jest.mock('expo-router', () => ({
    useLocalSearchParams: () => ({}),
}));

jest.mock('@context/server', () => ({
    useServerUrl: () => 'https://chat.bettermost.org',
}));

jest.mock('@actions/remote/thread', () => ({
    fetchAndSwitchToThread: jest.fn().mockResolvedValue({}),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    createHarnessThread: jest.fn(),
    fetchHarnessProviders: jest.fn().mockResolvedValue({data: []}),
    fetchHarnessThreads: jest.fn().mockResolvedValue({data: []}),
}));

jest.mock('@agents/screens/navigation', () => ({
    consumePendingOpenAgentComposer: jest.fn(() => false),
    goToAgentEnvironment: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
}));

const SERVER_URL = 'https://chat.bettermost.org';

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
    return {
        id: 'th-1',
        environment_id: 'env-1',
        owner_user_id: 'user-1',
        channel_id: 'dm-1',
        root_post_id: 'root-1',
        bot_user_id: 'bot-1',
        driver_kind: 'codex',
        model: 'gpt-6.2-sol',
        runtime_mode: 'auto',
        interaction_mode: 'default',
        cwd: '/workspace',
        title: 'Sales Dashboard Example',
        title_source: 'auto',
        archived_at: 0,
        create_at: 1000,
        update_at: 2000,
        delete_at: 0,
        ...overrides,
    };
}

describe('HarnessThreadsListView', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER_URL);
    });

    test('renders active harness threads and creates a new thread with selected provider', async () => {
        harnessStore.setProviders(SERVER_URL, [
            {
                id: 'prov-codex',
                environment_id: 'env-1',
                driver_kind: 'codex',
                instance_key: 'codex',
                display_name: 'Codex',
                enabled: true,
                status: 'ready',
                auth_status: 'authenticated',
                capabilities: {
                    supports_steer: true,
                    supports_interrupt: true,
                    supports_plan_mode: true,
                    supports_approvals: true,
                    supports_user_input: true,
                    supports_reasoning: true,
                    supports_resume: true,
                    supports_attachments: true,
                },
                models: [{id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol'}],
                update_at: 1000,
            },
        ]);
        harnessStore.setThreads(SERVER_URL, [
            makeThread({id: 'th-1', title: 'Sales Dashboard Example', root_post_id: 'root-1'}),
        ]);
        (createHarnessThread as jest.Mock).mockResolvedValue({
            data: makeThread({id: 'th-new', title: 'New Chat', root_post_id: 'root-new'}),
        });

        const {getAllByTestId, getByTestId, getByText} = renderWithIntlAndTheme(
            <HarnessThreadsListView initialOpenComposer={true}/>,
        );

        await waitFor(() => {
            expect(fetchHarnessThreads).toHaveBeenCalledWith(SERVER_URL, false);
            expect(fetchHarnessProviders).toHaveBeenCalledWith(SERVER_URL);
        });

        expect(getByText('Sales Dashboard Example')).toBeTruthy();
        expect(getAllByTestId('agent_provider_icon.codex')).toHaveLength(2);

        fireEvent.changeText(getByTestId('agent_threads_list.prompt_input'), 'Build a KPI chart');
        fireEvent.press(getByTestId('agent_threads_list.start_chat_button'));

        await waitFor(() => {
            expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, {
                driver_kind: 'codex',
                initial_prompt: 'Build a KPI chart',
            });
            expect(fetchAndSwitchToThread).toHaveBeenCalledWith(SERVER_URL, 'root-new', false);
        });
    });
});
