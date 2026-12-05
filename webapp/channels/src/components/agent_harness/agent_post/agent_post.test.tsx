// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AgentRunDetail, AgentRuntimeRequest} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';

import AgentPost from 'components/agent_harness/agent_post/agent_post';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

jest.mock('components/post_markdown', () => {
    return jest.fn((props: any) => <div data-testid='post-markdown'>{props.message}</div>);
});

describe('components/agent_harness/AgentPost', () => {
    const basePost = {
        id: 'post_ai_1',
        channel_id: 'ch_dm_1',
        type: 'custom_llmbot',
        message: 'Persisted final answer',
        props: {
            harness_run_id: 'run_1',
            harness_thread_id: 'th_1',
            harness_driver: 'codex',
            harness_model: 'gpt-5-codex',
            harness_status: 'running',
            llm_reasoning: 'Step 1: inspect files',
            annotations: JSON.stringify([
                {url: 'https://docs.example.com/guide', title: 'Guide', index: 1},
                {url: `${'java'}script:alert(1)`, title: 'Blocked'},
            ]),
        },
    } as unknown as Post;

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('renders streaming markdown, collapsible reasoning, steps, stop button, and safe citations', async () => {
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'running',
                started_at: 100,
                completed_at: 0,
                create_at: 100,
            },
            items: [
                {
                    id: 'item_cmd_1',
                    run_id: 'run_1',
                    ordinal: 1,
                    kind: 'command',
                    status: 'completed',
                    title: 'npm test',
                    payload: {exit_code: 0},
                    create_at: 101,
                    update_at: 102,
                },
            ],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);
        const interruptSpy = jest.spyOn(Client4, 'interruptHarnessThread').mockResolvedValue(undefined);

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {
                            post_ai_1: {
                                postId: 'post_ai_1',
                                text: 'Live streaming delta...',
                                reasoning: 'Live reasoning thoughts',
                                isReasoningDone: false,
                                isStreaming: true,
                                cancelled: false,
                                updatedAt: 1000,
                            },
                        },
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                    },
                },
            },
        );

        expect(screen.getByTestId('post-markdown')).toHaveTextContent('Live streaming delta...');
        expect(screen.getByText('codex')).toBeInTheDocument();
        expect(screen.getByText('gpt-5-codex')).toBeInTheDocument();

        // Reasoning starts collapsed and expands on click
        expect(screen.queryByTestId('agent-post-reasoning-body-post_ai_1')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-post-reasoning-toggle-post_ai_1'));
        expect(screen.getByTestId('agent-post-reasoning-body-post_ai_1')).toHaveTextContent('Live reasoning thoughts');

        // Steps list expands and renders turn items
        await userEvent.click(screen.getByTestId('agent-post-steps-toggle-post_ai_1'));
        expect(screen.getByTestId('agent-post-steps-list-post_ai_1')).toHaveTextContent('npm test');

        // Citations filter out unsafe javascript: URLs
        expect(screen.getByText('[1] Guide')).toBeInTheDocument();
        expect(screen.queryByText('Blocked')).not.toBeInTheDocument();

        // Stop button interrupts active turn
        await userEvent.click(screen.getByTestId('agent-post-stop-post_ai_1'));
        await waitFor(() => {
            expect(interruptSpy).toHaveBeenCalledWith('th_1');
        });
    });

    test('renders interactive approval and user_input runtime request cards and submits responses', async () => {
        const approvalReq: AgentRuntimeRequest = {
            id: 'req_approve_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                tool_name: 'shell',
                command: 'git status',
                reason: 'Inspect repository state',
            },
            create_at: 100,
            resolved_at: 0,
        };
        const inputReq: AgentRuntimeRequest = {
            id: 'req_input_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'user_input',
            status: 'pending',
            payload: {
                questions: [
                    {
                        id: 'env',
                        header: 'Environment',
                        question: 'Deploy target?',
                        options: [{label: 'staging'}, {label: 'prod'}],
                    },
                ],
            },
            create_at: 101,
            resolved_at: 0,
        };

        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'waiting_approval',
                started_at: 100,
                completed_at: 0,
                create_at: 100,
            },
            items: [],
            requests: [approvalReq, inputReq],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);
        const respondSpy = jest.spyOn(Client4, 'respondHarnessRuntimeRequest').
            mockResolvedValueOnce({...approvalReq, status: 'approved', resolved_at: 200}).
            mockResolvedValueOnce({...inputReq, status: 'answered', resolved_at: 201});

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {
                            req_approve_1: approvalReq,
                            req_input_1: inputReq,
                        },
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                    },
                },
            },
        );

        // Approve button sends approved response
        await userEvent.click(screen.getByTestId('agent-request-approve-req_approve_1'));
        await waitFor(() => {
            expect(respondSpy).toHaveBeenCalledWith('req_approve_1', 'approved', {decision: 'accept'});
        });

        // User input selection + submit sends structured answers
        await userEvent.click(screen.getByRole('button', {name: 'staging'}));
        await userEvent.click(screen.getByTestId('agent-request-submit-req_input_1'));
        await waitFor(() => {
            expect(respondSpy).toHaveBeenCalledWith('req_input_1', 'answered', {
                answers: {env: {selected: ['staging']}},
            });
        });
    });
});
