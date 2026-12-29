// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act} from '@testing-library/react-native';
import React from 'react';

import {clearConversationCacheForServer} from '@agents/actions/remote/conversation';
import {
    cancelHarnessTurn,
    fetchHarnessArtifactHtml,
    fetchHarnessRunDetail,
    respondHarnessRuntimeRequest,
} from '@agents/actions/remote/harness';
import {AgentConversationContext} from '@agents/screens/agent_conversation/context';
import harnessStore from '@agents/store/harness_store';
import streamingStore from '@agents/store/streaming_store';
import {BlockType, ToolCallStatusString, type AgentRunDetail, type AgentRuntimeRequest, type AgentThread} from '@agents/types';
import {Screens} from '@constants';
import {fireEvent, renderWithIntlAndTheme, waitFor} from '@test/intl-test-helper';
import TestHelper from '@test/test_helper';

import AgentPostLegacy from './agent_post_legacy';
import AgentPostNew from './agent_post_new';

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

const mockGetConversation = jest.fn().mockResolvedValue({
    id: 'th1',
    user_id: 'userA',
    bot_id: 'bot1',
    channel_id: 'dm1',
    root_post_id: 'post1',
    title: 'Harness thread',
    operation: 'dm',
    turns: [],
});

jest.mock('@managers/network_manager', () => ({
    __esModule: true,
    default: {
        getClient: jest.fn(() => ({
            getConversation: mockGetConversation,
        })),
    },
}));

jest.mock('@agents/actions/remote/generation_controls', () => ({
    regenerateResponse: jest.fn().mockResolvedValue({}),
    stopGeneration: jest.fn().mockResolvedValue({}),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    cancelHarnessTurn: jest.fn().mockResolvedValue({data: true}),
    fetchHarnessArtifactHtml: jest.fn().mockResolvedValue({
        data: '<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"><title>Widget</title></head><body><div id="root"><h1>$4.2M</h1></div></body></html>',
    }),
    fetchHarnessRunDetail: jest.fn().mockResolvedValue({}),
    fetchHarnessSecretRequests: jest.fn().mockResolvedValue({data: []}),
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

    it('shows the answer and localized steps without repeated metadata or an inline regenerate button', async () => {
        const thread = {id: 'th1'} as AgentThread;
        const post = makeHarnessPost({message: 'First.Second.'});
        harnessStore.setRunDetail(SERVER_URL, {
            ...sampleRunDetail,
            run: {...sampleRunDetail.run, status: 'running'},
            requests: [],
            items: [
                {...sampleRunDetail.items[0], id: 'text1', kind: 'text', payload: {text: 'First.'}},
                ...sampleRunDetail.items,
                {...sampleRunDetail.items[1], id: 'text2', kind: 'text', payload: {text: 'Second.'}},
            ],
        });
        const {queryByTestId, getByTestId, findByTestId, getByText} = renderWithIntlAndTheme(
            <AgentConversationContext.Provider value={thread}>
                <AgentPostNew
                    post={post}
                    conversationId='th1'
                    currentUserId='userA'
                    location={Screens.THREAD}
                    isDM={true}
                    isHarnessEnabled={true}
                />
            </AgentConversationContext.Provider>,
            {locale: 'ru'},
        );
        expect(await findByTestId('mock-markdown')).toHaveTextContent('First. Second.');
        expect(getByText('2 шага')).toBeVisible();
        expect(queryByTestId('agents.harness.post_header.post1')).toBeNull();
        expect(queryByTestId('agents.controls_bar.regenerate_button')).toBeNull();
        const toggle = getByTestId('agents.harness.steps.post1.toggle');
        expect(toggle).toHaveProp('accessibilityState', expect.objectContaining({expanded: false}));
        fireEvent.press(toggle);
        expect(toggle).toHaveProp('accessibilityState', expect.objectContaining({expanded: true}));
        expect(getByText('Изменение файла')).toBeVisible();
        expect(getByText('Агент работает…')).toBeVisible();
        expect(getByTestId('agents.controls_bar.stop_button')).toBeVisible();
        await act(async () => {
            harnessStore.setRunDetail(SERVER_URL, {...sampleRunDetail, run: {...sampleRunDetail.run, status: 'completed'}, requests: []});
        });
        expect(queryByTestId('agents.controls_bar.stop_button')).toBeNull();
        expect(queryByTestId('agents.controls_bar.regenerate_button')).toBeNull();
    });

    it('does not ask for approval again when an older run follows the decision', async () => {
        harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);
        const {getByTestId, queryByTestId, getByText} = renderWithIntlAndTheme(
            <AgentConversationContext.Provider value={{id: 'th1'} as AgentThread}>
                <AgentPostNew
                    post={makeHarnessPost()}
                    conversationId='th1'
                    currentUserId='userA'
                    location={Screens.THREAD}
                    isDM={true}
                    isHarnessEnabled={true}
                />
            </AgentConversationContext.Provider>,
        );
        expect(getByTestId('agents.harness.request.req-approve-1.approve')).toBeVisible();
        await act(async () => {
            harnessStore.upsertRuntimeRequest(SERVER_URL, {...approvalRequest, status: 'approved', resolved_at: 4000});
            harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);
        });
        expect(getByText('Approved')).toBeVisible();
        expect(queryByTestId('agents.harness.request.req-approve-1.approve')).toBeNull();
        expect(queryByTestId('agents.harness.post_status.post1')).toBeNull();

        await act(async () => {
            harnessStore.setRunDetail(SERVER_URL, {
                ...sampleRunDetail,
                run: {...sampleRunDetail.run, status: 'completed', completed_at: 5000},
                requests: [{...approvalRequest, status: 'approved', resolved_at: 4000}],
            });
            harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);
        });
        expect(queryByTestId('agents.controls_bar.stop_button')).toBeNull();
    });

    it('renders zero harness chrome and does not fetch run details when EnableAgentHarness is false', async () => {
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

        // The legacy conversation still loads asynchronously with the harness off.
        await act(async () => {
            await mockGetConversation.mock.results[0].value;
        });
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

    describe('tool calls carried by both the run steps and the conversation rounds', () => {
        const toolConversation = {
            id: 'th1',
            user_id: 'userA',
            bot_id: 'bot1',
            channel_id: 'dm1',
            root_post_id: 'post1',
            title: 'Harness thread',
            operation: 'dm',
            turns: [
                {id: 't0', post_id: null, role: 'user', content: [], sequence: 0, tokens_in: 0, tokens_out: 0},
                {
                    id: 't1',
                    post_id: 'post1',
                    role: 'assistant',
                    sequence: 1,
                    tokens_in: 0,
                    tokens_out: 0,
                    content: [
                        {type: BlockType.Text, text: 'Ran the suite.'},
                        {
                            type: BlockType.ToolUse,
                            id: 'tu_run_tests',
                            name: 'run_command',
                            input: {cmd: 'npm test'},
                            status: ToolCallStatusString.Success,
                        },
                    ],
                },
            ],
        };

        it('should list each tool call once, in the steps timeline, when the run has steps', async () => {
            mockGetConversation.mockResolvedValueOnce(toolConversation);
            harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);

            const {getByTestId, findByText, queryByTestId} = renderWithIntlAndTheme(
                <AgentPostNew
                    post={makeHarnessPost({message: 'Ran the suite.'})}
                    conversationId='th1'
                    currentUserId='userA'
                    location={Screens.CHANNEL}
                    isDM={true}
                    isHarnessEnabled={true}
                />,
            );

            expect(await findByText('Ran the suite.')).toBeTruthy();
            expect(getByTestId('agents.harness.steps.post1.toggle')).toBeTruthy();
            expect(queryByTestId('agents.tool_card.tu_run_tests')).toBeNull();
        });

        it('should keep the conversation tool rows when the run has no steps to show', async () => {
            mockGetConversation.mockResolvedValueOnce(toolConversation);
            harnessStore.setRunDetail(SERVER_URL, {...sampleRunDetail, items: []});

            const {findByTestId, queryByTestId} = renderWithIntlAndTheme(
                <AgentPostNew
                    post={makeHarnessPost({message: 'Ran the suite.'})}
                    conversationId='th1'
                    currentUserId='userA'
                    location={Screens.CHANNEL}
                    isDM={true}
                    isHarnessEnabled={true}
                />,
            );

            expect(await findByTestId('agents.tool_card.tu_run_tests')).toBeTruthy();
            expect(queryByTestId('agents.harness.steps.post1.toggle')).toBeNull();
        });

        it('should keep a pending tool call and its approve action when the run has steps', async () => {
            const [userTurn, assistantTurn] = toolConversation.turns;
            mockGetConversation.mockResolvedValueOnce({
                ...toolConversation,
                turns: [userTurn, {
                    ...assistantTurn,
                    approval_state: 'call',
                    content: [
                        ...assistantTurn.content,
                        {
                            type: BlockType.ToolUse,
                            id: 'tu_pending',
                            name: 'delete_branch',
                            input: {branch: 'old'},
                            status: ToolCallStatusString.Pending,
                        },
                    ],
                }],
            });
            harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);

            const {findByTestId, getByTestId, queryByTestId} = renderWithIntlAndTheme(
                <AgentPostNew
                    post={makeHarnessPost({message: 'Ran the suite.'})}
                    conversationId='th1'
                    currentUserId='userA'
                    location={Screens.CHANNEL}
                    isDM={true}
                    isHarnessEnabled={true}
                />,
            );

            expect(await findByTestId('agents.tool_card.tu_pending')).toBeTruthy();
            expect(getByTestId('agents.tool_card.tu_pending.approve')).toBeTruthy();
            expect(getByTestId('agents.harness.steps.post1.toggle')).toBeTruthy();
            expect(queryByTestId('agents.tool_card.tu_run_tests')).toBeNull();
        });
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

    it('removes outstanding approval controls when the run has already finished', async () => {
        harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);
        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost()}
                conversationId='th1'
                currentUserId='userA'
                location={Screens.THREAD}
                isDM={true}
                isHarnessEnabled={true}
            />,
        );
        expect(getByTestId('agents.harness.request.req-approve-1.approve')).toBeVisible();
        await act(async () => {
            harnessStore.setRunDetail(SERVER_URL, {
                ...sampleRunDetail,
                run: {...sampleRunDetail.run, status: 'interrupted', completed_at: 5000},
                requests: [],
            });
        });
        expect(queryByTestId('agents.harness.request.req-approve-1')).toBeNull();
        expect(queryByTestId('agents.controls_bar.stop_button')).toBeNull();
    });

    it('does not expose cached permission details on a shared response for another person', () => {
        harnessStore.setRunDetail(SERVER_URL, sampleRunDetail);
        const {queryByTestId} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost()}
                conversationId='th1'
                currentUserId='userB'
                location={Screens.CHANNEL}
                isDM={false}
                isHarnessEnabled={true}
            />,
        );
        expect(queryByTestId('agents.harness.request.req-approve-1')).toBeNull();
        expect(queryByTestId('agents.harness.steps.post1')).toBeNull();
        expect(mockGetConversation).not.toHaveBeenCalled();
    });

    it('renders HTML widget cleanly in shared channel main chat for non-owner without conversation 403 error', async () => {
        const artifactMessage = [
            'Here is the Q4 report:',
            '```bettermost-html-artifact',
            '{"artifact_id":"art_chan_0001","title":"Q4 Metrics","height":320}',
            '```',
        ].join('\n');

        const {getByTestId, queryByText} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost({
                    id: 'post_shared',
                    message: artifactMessage,
                    props: {
                        llm_requester_user_id: 'userA',
                        conversation_id: 'th_shared',
                        harness_thread_id: 'th_shared',
                        harness_run_id: 'run_shared',
                        harness_driver: 'claude',
                        harness_status: 'completed',
                    },
                })}
                conversationId='th_shared'
                currentUserId='userB'
                location={Screens.CHANNEL}
                isDM={false}
                isHarnessEnabled={true}
            />,
        );

        await waitFor(() => {
            expect(fetchHarnessArtifactHtml).toHaveBeenCalledWith(SERVER_URL, 'art_chan_0001', 'light');
            expect(getByTestId('agents.html_render.webview.art_chan_0001')).toBeTruthy();
        });
        expect(mockGetConversation).not.toHaveBeenCalled();
        expect(fetchHarnessRunDetail).not.toHaveBeenCalled();
        expect(queryByText('Failed to load conversation data')).toBeNull();
        expect(getByTestId('mock-markdown').props.children).toBe('Here is the Q4 report:');
    });

    it('preserves persisted post.message HTML widget even when a streaming round has an incomplete fence', async () => {
        const persistedMessage = [
            'Report:',
            '```bettermost-html-artifact',
            '{"artifact_id":"art_chan_0001","title":"Q4 Metrics"}',
            '```',
        ].join('\n');

        streamingStore.startStreaming(SERVER_URL, 'post_stream_partial');
        streamingStore.updateMessage(SERVER_URL, 'post_stream_partial', 'Streaming next widget...\n```bettermost-html-artifact\n{"artifact_id":"art_partial');

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost({
                    id: 'post_stream_partial',
                    message: persistedMessage,
                    props: {
                        llm_requester_user_id: 'userA',
                        conversation_id: 'th_partial',
                        harness_thread_id: 'th_partial',
                        harness_run_id: 'run_partial',
                        harness_driver: 'claude',
                        harness_status: 'running',
                    },
                })}
                conversationId='th_partial'
                currentUserId='userA'
                location={Screens.CHANNEL}
                isDM={true}
                isHarnessEnabled={true}
            />,
        );

        await waitFor(() => {
            expect(getByTestId('agents.html_render.webview.art_chan_0001')).toBeTruthy();
        });
    });

    it('renders HTML widget from AgentPostLegacy fallback and strips raw artifact fence', async () => {
        const artifactMessage = [
            'Summary:',
            '```bettermost-html-artifact',
            '{"artifact_id":"art_legacy_01","title":"Legacy KPI"}',
            '```',
        ].join('\n');

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentPostLegacy
                post={TestHelper.fakePostModel({
                    id: 'post_legacy',
                    message: artifactMessage,
                    props: {llm_requester_user_id: 'userA'},
                })}
                currentUserId='userA'
                location={Screens.CHANNEL}
                isDM={false}
            />,
        );

        await waitFor(() => {
            expect(getByTestId('agents.html_render.webview.art_legacy_01')).toBeTruthy();
        });
        expect(getByTestId('mock-markdown').props.children).toBe('Summary:');
    });

    it('renders empty completed fallback notice and Try again action for persisted empty harness posts', async () => {
        const {regenerateResponse} = require('@agents/actions/remote/generation_controls');
        harnessStore.setRunDetail(SERVER_URL, {
            ...sampleRunDetail,
            run: {...sampleRunDetail.run, id: 'run_empty', status: 'completed'},
            items: [],
            requests: [],
        });

        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost({
                    id: 'post_empty_mobile',
                    message: '',
                    props: {
                        llm_requester_user_id: 'userA',
                        conversation_id: 'th1',
                        harness_thread_id: 'th1',
                        harness_run_id: 'run_empty',
                        harness_driver: 'codex',
                        harness_status: 'completed',
                        reasoning_summary: 'Thinking...',
                    },
                })}
                conversationId='th1'
                currentUserId='userA'
                location={Screens.THREAD}
                isDM={true}
                isHarnessEnabled={true}
            />,
            {locale: 'ru'},
        );

        expect(await waitFor(() => getByTestId('agents.harness.empty_fallback.post_empty_mobile'))).toBeVisible();
        expect(getByText('Агент завершил работу без ответа.')).toBeVisible();
        fireEvent.press(getByTestId('agents.harness.empty_fallback_retry.post_empty_mobile'));
        expect(regenerateResponse).toHaveBeenCalledWith(SERVER_URL, 'post_empty_mobile');
    });

    it('reconciles stale running steps on completed runs in HarnessTurnItems', () => {
        harnessStore.setRunDetail(SERVER_URL, {
            ...sampleRunDetail,
            run: {...sampleRunDetail.run, status: 'completed', completed_at: 2000},
            requests: [],
            items: [
                {
                    id: 'item_stale_ok',
                    run_id: 'run1',
                    ordinal: 1,
                    kind: 'command',
                    status: 'running',
                    title: 'git status',
                    payload: {command: 'git status', exit_code: 0},
                    create_at: 1100,
                    update_at: 1200,
                },
                {
                    id: 'item_stale_fail',
                    run_id: 'run1',
                    ordinal: 2,
                    kind: 'command',
                    status: 'running',
                    title: 'pytest',
                    payload: {command: 'pytest', exit_code: 1, output: 'failed'},
                    create_at: 1300,
                    update_at: 1400,
                },
            ],
        });

        const {getByTestId, getByText, queryByText} = renderWithIntlAndTheme(
            <AgentPostNew
                post={makeHarnessPost({props: {...makeHarnessPost().props, harness_status: 'completed'}})}
                conversationId='th1'
                currentUserId='userA'
                location={Screens.CHANNEL}
                isDM={true}
                isHarnessEnabled={true}
            />,
        );

        fireEvent.press(getByTestId('agents.harness.steps.post1.toggle'));
        expect(queryByText('Running')).toBeNull();
        expect(getByText('Completed')).toBeTruthy();
        expect(getByText('Failed')).toBeTruthy();
    });
});
