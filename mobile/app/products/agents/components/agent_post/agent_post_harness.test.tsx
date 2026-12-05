// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act} from '@testing-library/react-native';
import React from 'react';

import {clearConversationCacheForServer} from '@agents/actions/remote/conversation';
import {
    cancelHarnessTurn,
    fetchHarnessRunDetail,
    respondHarnessRuntimeRequest,
} from '@agents/actions/remote/harness';
import harnessStore from '@agents/store/harness_store';
import streamingStore from '@agents/store/streaming_store';
import {Screens} from '@constants';
import {fireEvent, renderWithIntlAndTheme} from '@test/intl-test-helper';
import TestHelper from '@test/test_helper';

import AgentPostNew from './agent_post_new';

import type {AgentRunDetail, AgentRuntimeRequest} from '@agents/types';
import type PostModel from '@typings/database/models/servers/post';

const SERVER_URL = 'https://test.mattermost.com';

jest.mock('@components/markdown', () => {
    const {Text} = require('react-native');
    const MockMarkdown = ({value}: {value: string}) => (
        <Text testID='mock-markdown'>{value}</Text>
    );
    return MockMarkdown;
});

jest.mock('@context/server', () => ({
    useServerUrl: () => SERVER_URL,
}));

jest.mock('@managers/network_manager', () => ({
    __esModule: true,
    default: {
        getClient: jest.fn(() => ({
            getConversation: jest.fn().mockResolvedValue({
                id: 'th1',
                user_id: 'userA',
                bot_id: 'bot1',
                channel_id: 'dm1',
                root_post_id: 'post1',
                title: 'Harness thread',
                operation: 'dm',
                turns: [],
            }),
        })),
    },
}));

jest.mock('@agents/actions/remote/generation_controls', () => ({
    regenerateResponse: jest.fn().mockResolvedValue({}),
    stopGeneration: jest.fn().mockResolvedValue({}),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    cancelHarnessTurn: jest.fn().mockResolvedValue({data: true}),
    fetchHarnessRunDetail: jest.fn().mockResolvedValue({}),
    respondHarnessRuntimeRequest: jest.fn().mockResolvedValue({data: {}}),
}));

const approvalRequest: AgentRuntimeRequest = {
    id: 'req-approve-1',
    run_id: 'run1',
    agent_thread_id: 'th1',
    kind: 'approval',
    status: 'pending',
    payload: {
        tool_name: 'shell',
        command: ['npm', 'test'],
        reason: 'Run mobile unit tests',
    },
    create_at: 1000,
    resolved_at: 0,
};

const userInputRequest: AgentRuntimeRequest = {
    id: 'req-input-1',
    run_id: 'run1',
    agent_thread_id: 'th1',
    kind: 'user_input',
    status: 'pending',
    payload: {
        title: 'Choose target',
        questions: [
            {
                id: 'q1',
                question: 'Which platform?',
                options: [
                    {label: 'iOS', description: 'Apple mobile'},
                    {label: 'Android', description: 'Google mobile'},
                ],
                multiSelect: false,
            },
        ],
    },
    create_at: 2000,
    resolved_at: 0,
};

const sampleRunDetail: AgentRunDetail = {
    run: {
        id: 'run1',
        agent_thread_id: 'th1',
        response_post_id: 'post1',
        driver_kind: 'codex',
        model: 'gpt-5-codex',
        status: 'waiting_approval',
        started_at: 1000,
        completed_at: 0,
        create_at: 1000,
    },
    items: [
        {
            id: 'item1',
            run_id: 'run1',
            ordinal: 1,
            kind: 'command',
            status: 'completed',
            title: 'Run jest suite',
            payload: {command: 'npm test', exit_code: 0},
            create_at: 1100,
            update_at: 1200,
        },
        {
            id: 'item2',
            run_id: 'run1',
            ordinal: 2,
            kind: 'file_change',
            status: 'completed',
            title: 'Modified agent_post_new.tsx',
            payload: {path: 'agent_post_new.tsx'},
            create_at: 1300,
            update_at: 1400,
        },
    ],
    requests: [approvalRequest],
};

function makeHarnessPost(overrides: Partial<PostModel> = {}): PostModel {
    return TestHelper.fakePostModel({
        id: 'post1',
        message: 'Checking tests (source: https://example.com/docs)',
        props: {
            llm_requester_user_id: 'userA',
            conversation_id: 'th1',
            harness_thread_id: 'th1',
            harness_run_id: 'run1',
            harness_driver: 'codex',
            harness_model: 'gpt-5-codex',
            harness_status: 'waiting_approval',
            reasoning_summary: 'Checking test files first.',
            annotations: JSON.stringify([
                {type: 'url_citation', url: 'https://example.com/docs', title: 'Docs', index: 1},
            ]),
        },
        ...overrides,
    });
}

describe('AgentPostNew — Native Agent Harness integration', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER_URL);
        streamingStore.removeServer(SERVER_URL);
        clearConversationCacheForServer(SERVER_URL);
    });

    it('renders zero harness chrome and does not fetch run details when EnableAgentHarness is false', () => {
        harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);

        const {queryByTestId} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost()}
                conversationId='th1'
                currentUserId='userA'
                location={Screens.CHANNEL}
                isDM={true}
                isHarnessEnabled={false}
            />,
        );

        expect(queryByTestId('agents.harness.post_header.post1')).toBeNull();
        expect(queryByTestId('agents.harness.steps.post1')).toBeNull();
        expect(queryByTestId('agents.harness.request.req-approve-1')).toBeNull();
        expect(fetchHarnessRunDetail).not.toHaveBeenCalled();
    });

    it('renders harness badges, collapsible agentturnitems, approval card, citations, and Stop action when enabled', async () => {
        harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);

        const {getByTestId, getByText, queryByTestId} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost()}
                conversationId='th1'
                currentUserId='userA'
                location={Screens.CHANNEL}
                isDM={true}
                isHarnessEnabled={true}
            />,
        );

        expect(getByTestId('agents.harness.post_header.post1')).toBeTruthy();
        expect(getByText('codex')).toBeTruthy();
        expect(getByText('gpt-5-codex')).toBeTruthy();
        expect(getByText('2 steps')).toBeTruthy();

        // Expand steps timeline
        expect(queryByTestId('agents.harness.steps.post1.list')).toBeNull();
        fireEvent.press(getByTestId('agents.harness.steps.post1.toggle'));
        expect(getByTestId('agents.harness.steps.post1.list')).toBeTruthy();
        expect(getByText('Run jest suite')).toBeTruthy();
        expect(getByText('Modified agent_post_new.tsx')).toBeTruthy();

        // Approve runtime request
        await act(async () => {
            fireEvent.press(getByTestId('agents.harness.request.req-approve-1.approve'));
        });
        expect(respondHarnessRuntimeRequest).toHaveBeenCalledWith(
            SERVER_URL,
            'req-approve-1',
            'approved',
            {decision: 'accept'},
        );

        // Deny runtime request
        await act(async () => {
            fireEvent.press(getByTestId('agents.harness.request.req-approve-1.deny'));
        });
        expect(respondHarnessRuntimeRequest).toHaveBeenCalledWith(
            SERVER_URL,
            'req-approve-1',
            'rejected',
            {decision: 'decline'},
        );

        // Stop active turn routes to cancelHarnessTurn with harness thread id
        await act(async () => {
            fireEvent.press(getByTestId('agents.controls_bar.stop_button'));
        });
        expect(cancelHarnessTurn).toHaveBeenCalledWith(SERVER_URL, 'post1', 'th1');
    });

    it('submits structured answers for user_input runtime requests', async () => {
        harnessStore.setRunDetail(SERVER_URL, {
            ...sampleRunDetail,
            requests: [userInputRequest],
        });

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost()}
                conversationId='th1'
                currentUserId='userA'
                location={Screens.CHANNEL}
                isDM={true}
                isHarnessEnabled={true}
            />,
        );

        fireEvent.press(getByTestId('agents.harness.request.req-input-1.option.iOS'));
        fireEvent.changeText(getByTestId('agents.harness.request.req-input-1.custom_input'), 'iPhone 16');

        await act(async () => {
            fireEvent.press(getByTestId('agents.harness.request.req-input-1.submit'));
        });

        expect(respondHarnessRuntimeRequest).toHaveBeenCalledWith(
            SERVER_URL,
            'req-input-1',
            'answered',
            {
                answers: {
                    q1: {selected: ['iOS'], custom: 'iPhone 16'},
                },
            },
        );
    });
});
