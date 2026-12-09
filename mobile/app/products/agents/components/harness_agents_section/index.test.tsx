// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {fetchHarnessThreads} from '@agents/actions/remote/harness';
import {goToAgentThreadsList} from '@agents/screens/navigation';
import harnessStore from '@agents/store/harness_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import HarnessAgentsSection from './index';

import type {AgentThread} from '@agents/types';

jest.mock('@context/server', () => ({
    useServerUrl: () => 'https://chat.bettermost.org',
}));

jest.mock('@actions/remote/thread', () => ({
    fetchAndSwitchToThread: jest.fn(),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    fetchHarnessThreads: jest.fn().mockResolvedValue({data: []}),
}));

jest.mock('@agents/screens/navigation', () => ({
    goToAgentThreadsList: jest.fn(),
}));

const SERVER_URL = 'https://chat.bettermost.org';

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
    return {
        id: 'th-1',
        environment_id: 'env-1',
        owner_user_id: 'user-1',
        channel_id: 'dm-1',
        root_post_id: 'post-root-1',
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

describe('HarnessAgentsSection', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER_URL);
    });

    test('fetches harness threads on mount and opens selected thread on press', async () => {
        harnessStore.setThreads(SERVER_URL, [
            makeThread({id: 'th-1', title: 'Sales Dashboard Example', root_post_id: 'root-1', driver_kind: 'codex', update_at: 3000}),
            makeThread({id: 'th-2', title: 'Antigravity Research', root_post_id: 'root-3', driver_kind: 'antigravity', update_at: 2500}),
            makeThread({id: 'th-archived', title: 'Archived Chat', root_post_id: 'root-2', archived_at: 1500, update_at: 4000}),
        ]);

        const {getByText, queryByText, getByTestId} = renderWithIntlAndTheme(<HarnessAgentsSection/>);

        await waitFor(() => {
            expect(fetchHarnessThreads).toHaveBeenCalledWith(SERVER_URL, false);
        });

        expect(getByText('Sales Dashboard Example')).toBeTruthy();
        expect(getByText('Codex')).toBeTruthy();
        expect(getByText('Antigravity Research')).toBeTruthy();
        expect(getByText('Antigravity')).toBeTruthy();
        expect(queryByText('Archived Chat')).toBeNull();

        fireEvent.press(getByTestId('channel_list.harness_agents.thread.th-1'));
        expect(fetchAndSwitchToThread).toHaveBeenCalledWith(SERVER_URL, 'root-1', false);

        fireEvent.press(getByTestId('channel_list.harness_agents.new_chat_button'));
        expect(goToAgentThreadsList).toHaveBeenCalledWith({openComposer: true});
    });

    test('shows New agent chat row when there are no active threads', () => {
        const {getByTestId} = renderWithIntlAndTheme(<HarnessAgentsSection/>);

        fireEvent.press(getByTestId('channel_list.harness_agents.empty_new_chat'));
        expect(goToAgentThreadsList).toHaveBeenCalledWith({openComposer: true});
    });
});
