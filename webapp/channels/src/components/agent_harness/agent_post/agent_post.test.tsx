// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AgentEnvironment, AgentRunDetail, AgentRuntimeRequest, AgentThread} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';

import AgentPost, {WAKING_STATUS_DELAY_MS} from 'components/agent_harness/agent_post/agent_post';
import {AgentThreadSurfaceContext} from 'components/agent_harness/agent_thread_surface_context';

import {act, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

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
        const stopSpy = jest.spyOn(Client4, 'stopAgentPost').mockRejectedValue(new Error('offline'));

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
                        threadDetailsById: {},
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

        // Stop ends only this answer: stopping the whole thread would also cancel queued messages.
        await userEvent.click(screen.getByTestId('agent-post-stop-post_ai_1'));
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not stop the agent. Please try again.');
        expect(stopSpy).toHaveBeenCalledWith('post_ai_1');
        expect(interruptSpy).not.toHaveBeenCalled();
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
                        threadDetailsById: {},
                    },
                },
            },
        );

        // Approve button sends approved response
        await userEvent.click(screen.getByTestId('agent-request-approve-req_approve_1'));
        await waitFor(() => {
            expect(respondSpy).toHaveBeenCalledWith('req_approve_1', 'approved', {decision: 'accept'});
        });

        // User input selection + submit sends canonical structured answers
        await userEvent.click(screen.getByRole('button', {name: 'staging'}));
        await userEvent.click(screen.getByTestId('agent-request-submit-req_input_1'));
        await waitFor(() => {
            expect(respondSpy).toHaveBeenCalledWith('req_input_1', 'answered', {
                answers: {env: {answers: ['staging']}},
            });
        });
    });

    test('supports mid-turn steer while running and hides steer when provider disables it', async () => {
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
            items: [],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);
        const steerSpy = jest.spyOn(Client4, 'steerHarnessThread').mockResolvedValue(undefined);

        const {unmount} = renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {
                            post_ai_1: {
                                postId: 'post_ai_1',
                                text: 'Working on it...',
                                isReasoningDone: true,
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
                        threadDetailsById: {},
                    },
                },
            },
        );

        await userEvent.click(screen.getByTestId('agent-post-steer-toggle-post_ai_1'));
        await userEvent.type(screen.getByTestId('agent-post-steer-input-post_ai_1'), 'Skip linting and run tests first');
        await userEvent.click(screen.getByTestId('agent-post-steer-submit-post_ai_1'));

        await waitFor(() => {
            expect(steerSpy).toHaveBeenCalledWith('th_1', 'Skip linting and run tests first');
        });
        expect(screen.getByTestId('agent-post-steer-feedback-post_ai_1')).toBeInTheDocument();

        unmount();

        // When provider explicitly reports supports_steer: false, hide steer toggle
        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {
                            post_ai_1: {
                                postId: 'post_ai_1',
                                text: 'Working on it...',
                                isReasoningDone: true,
                                isStreaming: true,
                                cancelled: false,
                                updatedAt: 1000,
                            },
                        },
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [{
                            id: 'prov_codex',
                            environment_id: 'env_1',
                            driver_kind: 'codex',
                            instance_key: 'default',
                            display_name: 'Codex',
                            enabled: true,
                            status: 'ready',
                            auth_status: 'authenticated',
                            capabilities: {
                                supports_steer: false,
                                supports_interrupt: true,
                                supports_plan_mode: false,
                                supports_approvals: true,
                                supports_user_input: true,
                                supports_reasoning: true,
                                supports_resume: true,
                                supports_attachments: true,
                            },
                            models: [],
                            update_at: 100,
                        }],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        expect(screen.queryByTestId('agent-post-steer-toggle-post_ai_1')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-post-stop-post_ai_1')).toBeInTheDocument();
    });

    test('a queued request says so and can be cancelled without stopping the current task', async () => {
        const run = (id: string, status: 'running' | 'queued', createAt: number): AgentRunDetail => ({
            run: {id, agent_thread_id: 'th_1', driver_kind: 'codex', status, started_at: 0, completed_at: 0, create_at: createAt},
            items: [],
            requests: [],
        });
        const queued = run('run_1', 'queued', 200);
        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(queued);
        const stop = jest.spyOn(Client4, 'stopAgentPost').mockRejectedValue(new Error('offline'));
        const interrupt = jest.spyOn(Client4, 'interruptHarnessThread').mockResolvedValue(undefined);
        const state = (runs: Record<string, AgentRunDetail>) => ({
            views: {agentHarness: {
                streamsByPostId: {},
                runDetailsByRunId: runs,
                runtimeRequestsById: {},
                environment: null,
                providers: [],
                threadsById: {},
                threadDetailsById: {},
            }},
        });
        const post = {...basePost, message: '', props: {...basePost.props, harness_status: 'queued'}} as Post;
        const view = (
            <AgentThreadSurfaceContext.Provider value={{hideExecutionControls: true, dockPendingRequests: true, minimalPostChrome: true}}>
                <AgentPost post={post}/>
            </AgentThreadSurfaceContext.Provider>
        );

        const {unmount} = renderWithContext(view, state({run_1: queued, run_0: run('run_0', 'running', 100)}) as any);
        expect(screen.getByTestId('agent-post-placeholder-post_ai_1')).toHaveTextContent('Queued');
        await userEvent.click(screen.getByTestId('agent-post-cancel-queued-post_ai_1'));
        expect(stop).toHaveBeenCalledWith('post_ai_1');

        // A failed cancel must not fall back to stopping the whole conversation.
        expect(interrupt).not.toHaveBeenCalled();
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        unmount();

        // After a reload the store does not know the task ahead until the thread is loaded.
        const load = jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: {id: 'th_1'} as AgentThread,
            runs: [queued.run, run('run_0', 'running', 100).run],
            pending_requests: [],
        });
        const reloaded = renderWithContext(view, state({}) as any);
        expect(await screen.findByTestId('agent-post-cancel-queued-post_ai_1')).toBeInTheDocument();
        expect(load).toHaveBeenCalledTimes(1);
        reloaded.unmount();

        // Nothing ahead of it: the request is starting, not waiting.
        load.mockResolvedValue({thread: {id: 'th_1'} as AgentThread, runs: [queued.run], pending_requests: []});
        renderWithContext(view, state({run_1: queued}) as any);
        expect(screen.getByTestId('agent-post-placeholder-post_ai_1')).toHaveTextContent('Working...');
        expect(screen.queryByTestId('agent-post-cancel-queued-post_ai_1')).not.toBeInTheDocument();
    });

    test('keeps private activity compact and distinguishes a rejected action from a completed action', async () => {
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'completed',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [{
                id: 'persisted',
                native_item_id: 'first',
                run_id: 'run_1',
                title: 'tool',
                kind: 'tool_call',
                ordinal: 1,
                status: 'completed',
                payload: {mcp_server: 'Accounting', mcp_tool: 'read_payments'},
                create_at: 101,
                update_at: 102,
            }],
            requests: [{
                id: 'denied',
                run_id: 'run_1',
                agent_thread_id: 'th_1',
                kind: 'approval',
                status: 'rejected',
                payload: {tool_name: 'mcp__Mail__send_email'},
                create_at: 100,
                resolved_at: 110,
            }],
        };
        const post = {
            ...basePost,
            props: {
                ...basePost.props,
                harness_status: 'completed',
                tool_calls: [
                    {id: 'first', name: 'mcp__Accounting__read_payments', status: 4},
                    {id: 'second', name: 'mcp::Mail::send_email', status: 2, arguments: {api_key: 'never-visible'}},
                    {id: 'third', name: 'read_file', status: 4, arguments: {path: '/tmp/Receipts.csv'}},
                ],
            },
        };
        renderWithContext(
            <AgentThreadSurfaceContext.Provider value={{hideExecutionControls: true, dockPendingRequests: true, minimalPostChrome: true}}>
                <AgentPost post={post}/>
            </AgentThreadSurfaceContext.Provider>,
            {views: {agentHarness: {runDetailsByRunId: {run_1: runDetail}}}},
        );

        const toggle = screen.getByTestId('agent-post-steps-toggle-post_ai_1');
        expect(toggle).toHaveTextContent('3 steps');
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('Thought process')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-runtime-request-denied')).toHaveTextContent('Declined');
        expect(screen.getByTestId('agent-runtime-request-denied')).not.toHaveTextContent('Approval required');
        await userEvent.click(toggle);
        const list = screen.getByTestId('agent-post-steps-list-post_ai_1');
        expect(list).toHaveTextContent('Accounting · Review payments');
        expect(list).toHaveTextContent('Mail · Send email');
        expect(list).toHaveTextContent('Declined');
        expect(list).toHaveTextContent('Receipts.csv');
        expect(list).not.toHaveTextContent('never-visible');
        expect(list).not.toHaveTextContent('mcp__');
    });

    test('hides AskUserQuestion and raw JSON payloads while displaying human-readable WorkLog entries', async () => {
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'claude',
                status: 'completed',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [
                {
                    id: 'item_ask',
                    run_id: 'run_1',
                    ordinal: 1,
                    kind: 'tool_call',
                    status: 'completed',
                    title: 'AskUserQuestion',
                    payload: {
                        tool_name: 'AskUserQuestion',
                        questions: [{question: 'Secret raw JSON that must not appear in WorkLog'}],
                    },
                    create_at: 101,
                    update_at: 102,
                },
                {
                    id: 'item_read',
                    run_id: 'run_1',
                    ordinal: 2,
                    kind: 'tool_call',
                    status: 'completed',
                    title: 'Read',
                    payload: {
                        tool_name: 'Read',
                        arguments: {file_path: '/home/user/workspace/README.md'},
                    },
                    create_at: 103,
                    update_at: 104,
                },
            ],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        // Single visible step renders cleanly as grouped cowork summary without raw JSON or AskUserQuestion
        const summaryBar = screen.getByTestId('agent-post-worklog-summary-post_ai_1');
        expect(summaryBar).toHaveTextContent('Reviewed README.md');
        expect(summaryBar).not.toHaveTextContent('AskUserQuestion');

        const toggle = screen.getByTestId('agent-post-steps-toggle-post_ai_1');
        await userEvent.click(toggle);
        const list = screen.getByTestId('agent-post-steps-list-post_ai_1');
        expect(list).toHaveTextContent('Read workspace/README.md');
        expect(list).not.toHaveTextContent('AskUserQuestion');
        expect(list).not.toHaveTextContent('Secret raw JSON');
    });

    test('preserves visible live streaming tool calls alongside hidden persisted plan items and never leaks raw JSON failure results', async () => {
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'claude',
                status: 'running',
                started_at: 100,
                completed_at: 0,
                create_at: 100,
            },
            items: [
                {
                    id: 'item_plan_hidden',
                    run_id: 'run_1',
                    ordinal: 1,
                    kind: 'plan',
                    status: 'completed',
                    title: 'Internal plan',
                    payload: {},
                    create_at: 101,
                    update_at: 102,
                },
            ],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {
                            post_ai_1: {
                                postId: 'post_ai_1',
                                text: 'Checking files...',
                                isReasoningDone: true,
                                isStreaming: true,
                                cancelled: false,
                                updatedAt: 1000,
                                toolCalls: [
                                    {
                                        id: 'tc_read_1',
                                        name: 'Read',
                                        status: 3,
                                        arguments: {file_path: '/home/user/workspace/notes.md'},
                                        result: '{"internal_code":500,"raw_stack":"secret"}',
                                    },
                                ],
                            },
                        },
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        const summaryBar = screen.getByTestId('agent-post-worklog-summary-post_ai_1');
        expect(summaryBar).toHaveTextContent('Reviewed notes.md');
        expect(screen.getByTestId('agent-post-live-thought-post_ai_1')).toHaveTextContent('Reading notes.md…');

        const toggle = screen.getByTestId('agent-post-steps-toggle-post_ai_1');
        await userEvent.click(toggle);
        const list = screen.getByTestId('agent-post-steps-list-post_ai_1');
        expect(list).toHaveTextContent('Read workspace/notes.md');
        expect(list).not.toHaveTextContent('internal_code');
        expect(list).not.toHaveTextContent('raw_stack');
    });

    test('preserves Codex file_change filenames from payload.changes and falls back to item title', async () => {
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'completed',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [
                {
                    id: 'item_fc_1',
                    run_id: 'run_1',
                    ordinal: 1,
                    kind: 'file_change',
                    status: 'completed',
                    title: 'Edit docs/notes.md',
                    payload: {
                        changes: [{path: 'docs/notes.md', kind: 'update'}],
                    },
                    create_at: 101,
                    update_at: 102,
                },
                {
                    id: 'item_fc_2',
                    run_id: 'run_1',
                    ordinal: 2,
                    kind: 'file_change',
                    status: 'completed',
                    title: 'Edit docs/guide.md',
                    payload: {},
                    create_at: 103,
                    update_at: 104,
                },
            ],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        const toggle = screen.getByTestId('agent-post-steps-toggle-post_ai_1');
        await userEvent.click(toggle);
        const list = screen.getByTestId('agent-post-steps-list-post_ai_1');
        expect(list).toHaveTextContent('Updated docs/notes.md');
        expect(list).toHaveTextContent('Edit docs/guide.md');
    });

    test('renders human-readable approval card with collapsed technical details and Allow for this thread option', async () => {
        const approvalReq: AgentRuntimeRequest = {
            id: 'req_human_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                tool_name: 'shell',
                command: 'python3 generate_q3_report.py --format=pdf',
                reason: 'Generate the Q3 executive summary PDF',
            },
            create_at: 100,
            resolved_at: 0,
        };
        const suppressedReq: AgentRuntimeRequest = {
            id: 'req_suppressed_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                tool_name: 'shell',
                command: 'rm -rf build',
                suppress_always_allow: true,
            },
            create_at: 101,
            resolved_at: 0,
        };
        const planReq: AgentRuntimeRequest = {
            id: 'req_plan_hidden',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'plan_review',
            status: 'pending',
            payload: {plan: 'Must never render a plan card'},
            create_at: 102,
            resolved_at: 0,
        };

        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'claude',
                status: 'waiting_approval',
                started_at: 100,
                completed_at: 0,
                create_at: 100,
            },
            items: [],
            requests: [approvalReq, suppressedReq, planReq],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);
        const respondSpy = jest.spyOn(Client4, 'respondHarnessRuntimeRequest').
            mockResolvedValue({...approvalReq, status: 'approved', resolved_at: 200});

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {
                            req_human_1: approvalReq,
                            req_suppressed_1: suppressedReq,
                            req_plan_hidden: planReq,
                        },
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        // Plan review requests are never rendered
        expect(screen.queryByTestId('agent-runtime-request-req_plan_hidden')).not.toBeInTheDocument();

        // Plain-English summary is shown immediately; raw command is hidden until expanded
        expect(screen.getByTestId('agent-request-summary-req_human_1')).toHaveTextContent('Generate the Q3 executive summary PDF');
        expect(screen.queryByTestId('agent-request-tech-body-req_human_1')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-request-tech-toggle-req_human_1'));
        expect(screen.getByTestId('agent-request-tech-body-req_human_1')).toHaveTextContent('python3 generate_q3_report.py --format=pdf');

        // Allow for this thread is shown on req_human_1 and hidden on suppressedReq
        expect(screen.queryByTestId('agent-request-allow-thread-req_suppressed_1')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-request-allow-thread-req_human_1'));
        expect(respondSpy).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole('button', {name: 'Allow and change access'}));
        await waitFor(() => {
            expect(respondSpy).toHaveBeenCalledWith('req_human_1', 'approved', {decision: 'acceptForSession'});
        });
    });

    test('explains a service failure in the language of the private chat and keeps the raw error collapsed', async () => {
        const message = 'HTTP 429 Too Many Requests';
        const post = {
            ...basePost,
            message,
            props: {
                ...basePost.props,
                harness_status: 'failed',
                agent_error: message,
                agent_error_structured: {
                    code: 'rate_limited',
                    title: 'Raw provider title',
                    description: 'Raw provider description',
                    retry_after_at: Date.now() + 120000,
                    recovery_action: 'retry',
                },
            },
        };
        renderWithContext(
            <AgentThreadSurfaceContext.Provider value={{hideExecutionControls: true, dockPendingRequests: true, minimalPostChrome: true}}>
                <AgentPost post={post}/>
            </AgentThreadSurfaceContext.Provider>,
        );
        expect(screen.getByText('Too many requests')).toBeInTheDocument();
        expect(screen.queryByText('Raw provider title')).not.toBeInTheDocument();
        expect(screen.queryByText(message)).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-post-error-retry-after-post_ai_1')).toHaveTextContent(/Try again after/);
        await userEvent.click(screen.getByTestId('agent-post-error-details-toggle-post_ai_1'));
        expect(screen.getByText(message)).toBeInTheDocument();
    });

    test('renders structured error recovery cards with actionable retry and quota/auth recovery', async () => {
        const failedPost = {
            ...basePost,
            id: 'post_err_1',
            message: 'HTTP 429 Too Many Requests: retry after 30s',
            props: {
                harness_run_id: 'run_err_1',
                harness_thread_id: 'th_1',
                harness_driver: 'codex',
                harness_status: 'failed',
                agent_error: 'HTTP 429 Too Many Requests: retry after 30s',
                agent_error_code: 'rate_limited',
                agent_error_structured: {
                    code: 'rate_limited',
                    title: 'Temporarily rate-limited',
                    description: 'The AI provider is handling too many requests right now.',
                    retry_after_at: Date.now() + 120000,
                    recovery_action: 'retry',
                },
            },
        } as unknown as Post;

        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_err_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'failed',
                error_message: 'HTTP 429 Too Many Requests: retry after 30s',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);
        const regenSpy = jest.spyOn(Client4, 'regenerateAgentPost').mockResolvedValue(runDetail.run);

        renderWithContext(
            <AgentPost post={failedPost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_err_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        const card = screen.getByTestId('agent-post-error-card-post_err_1');
        expect(card).toHaveTextContent('Temporarily rate-limited');
        expect(card).toHaveTextContent('The AI provider is handling too many requests right now.');
        expect(screen.getByTestId('agent-post-error-retry-after-post_err_1')).toHaveTextContent('Available again');

        // Raw error text is collapsed behind Technical details toggle
        expect(screen.queryByTestId('agent-post-run-error-post_err_1')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-post-error-details-toggle-post_err_1'));
        expect(screen.getByTestId('agent-post-run-error-post_err_1')).toHaveTextContent('HTTP 429 Too Many Requests');

        // Clicking Try again triggers regeneration
        await userEvent.click(screen.getByTestId('agent-post-error-action-retry-post_err_1'));
        await waitFor(() => {
            expect(regenSpy).toHaveBeenCalledWith('post_err_1');
        });
    });

    test('renders auth_expired recovery card with Reconnect provider action', async () => {
        const authFailedPost = {
            ...basePost,
            id: 'post_auth_err',
            message: '',
            props: {
                harness_run_id: 'run_auth_err',
                harness_thread_id: 'th_1',
                harness_driver: 'claude',
                harness_status: 'failed',
                agent_error: 'HTTP 401 Unauthorized: OAuth token expired',
            },
        } as unknown as Post;

        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_auth_err',
                agent_thread_id: 'th_1',
                driver_kind: 'claude',
                status: 'failed',
                error_message: 'HTTP 401 Unauthorized: OAuth token expired',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [],
            requests: [],
        };
        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);

        renderWithContext(
            <AgentPost post={authFailedPost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_auth_err: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        const card = screen.getByTestId('agent-post-error-card-post_auth_err');
        expect(card).toHaveTextContent('AI provider sign-in expired');
        expect(screen.getByTestId('agent-post-error-action-reconnect-post_auth_err')).toHaveTextContent('Reconnect provider');
    });

    test('ignores pending legacy plan_review when computing active streaming status', () => {
        const planReq: AgentRuntimeRequest = {
            id: 'req_plan_streaming',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'plan_review',
            status: 'pending',
            payload: {plan: 'Legacy plan must not stall streaming status'},
            create_at: 100,
            resolved_at: 0,
        };
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'claude',
                status: 'running',
                started_at: 100,
                completed_at: 0,
                create_at: 100,
            },
            items: [],
            requests: [planReq],
        };
        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);

        renderWithContext(
            <AgentPost post={basePost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {
                            post_ai_1: {
                                postId: 'post_ai_1',
                                runId: 'run_1',
                                threadId: 'th_1',
                                text: 'Streaming response',
                                isReasoningDone: true,
                                isStreaming: true,
                                cancelled: false,
                                updatedAt: 120,
                            },
                        },
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {req_plan_streaming: planReq},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        expect(screen.queryByTestId('agent-runtime-request-req_plan_streaming')).not.toBeInTheDocument();
        expect(screen.getAllByRole('status')[0]).toHaveTextContent('running');
        expect(screen.queryByText('waiting approval')).not.toBeInTheDocument();
    });

    describe('waking workspace status', () => {
        const queuedPost = {
            ...basePost,
            message: '',
            props: {...basePost.props, harness_status: 'queued', llm_reasoning: '', annotations: undefined},
        } as unknown as Post;
        const queuedRun: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'queued',
                started_at: 0,
                completed_at: 0,
                create_at: 100,
            },
            items: [],
            requests: [],
        };
        const makeEnv = (overrides: Partial<AgentEnvironment>): AgentEnvironment => ({
            id: 'env_1',
            owner_user_id: 'u_1',
            name: 'Default',
            provisioner_kind: 'k8s',
            status: 'waking',
            workspace_root: '/workspace',
            idle_suspend_minutes: 30,
            last_activity_at: 1,
            last_heartbeat_at: 1,
            create_at: 1,
            update_at: 1,
            delete_at: 0,
            ...overrides,
        });
        const renderQueued = (environment: AgentEnvironment, post: Post = queuedPost) => renderWithContext(
            <AgentPost post={post}/>,
            {
                entities: {
                    users: {currentUserId: 'u_1', profiles: {}},
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_1: queuedRun},
                        runtimeRequestsById: {},
                        environment,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        beforeEach(() => {
            jest.useFakeTimers();
            jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(queuedRun);
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('keeps the normal Working status during a fast wake and mentions the wake only once it is slow', () => {
            renderQueued(makeEnv({status: 'waking'}));

            const placeholder = screen.getByTestId('agent-post-placeholder-post_ai_1');
            expect(placeholder).toHaveTextContent('Working...');

            act(() => {
                jest.advanceTimersByTime(WAKING_STATUS_DELAY_MS - 1);
            });
            expect(placeholder).toHaveTextContent('Working...');

            act(() => {
                jest.advanceTimersByTime(1);
            });
            expect(placeholder).toHaveTextContent('Waking up workspace...');
        });

        test('never infers wake state from the viewer workspace for another requester run', () => {
            const otherUsersPost = {
                ...queuedPost,
                props: {...queuedPost.props, llm_requester_user_id: 'u_other'},
            } as unknown as Post;
            renderQueued(makeEnv({status: 'waking'}), otherUsersPost);

            act(() => {
                jest.advanceTimersByTime(WAKING_STATUS_DELAY_MS * 2);
            });
            expect(screen.getByTestId('agent-post-placeholder-post_ai_1')).toHaveTextContent('Working...');
        });

        test('never mentions waking when the workspace is already ready', () => {
            renderQueued(makeEnv({status: 'ready'}));

            act(() => {
                jest.advanceTimersByTime(WAKING_STATUS_DELAY_MS * 2);
            });
            expect(screen.getByTestId('agent-post-placeholder-post_ai_1')).toHaveTextContent('Working...');
        });
    });

    test('renders empty completed fallback notice with working Try again button for already-persisted empty posts', async () => {
        const emptyCompletedPost = {
            id: 'post_empty_1',
            channel_id: 'ch_dm_1',
            type: 'custom_llmbot',
            message: '',
            props: {
                harness_run_id: 'run_empty_1',
                harness_thread_id: 'th_1',
                harness_driver: 'codex',
                harness_status: 'completed',
                reasoning_summary: 'Analyzed the request',
            },
        } as unknown as Post;
        const emptyRunDetail: AgentRunDetail = {
            run: {
                id: 'run_empty_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'completed',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(emptyRunDetail);
        const regenSpy = jest.spyOn(Client4, 'regenerateAgentPost').mockResolvedValue({post_id: 'post_empty_1'} as any);

        renderWithContext(
            <AgentPost post={emptyCompletedPost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_empty_1: emptyRunDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        expect(screen.getByTestId('agent-post-empty-fallback-post_empty_1')).toHaveTextContent(
            'The agent finished without returning a response.',
        );
        await userEvent.click(screen.getByTestId('agent-post-empty-fallback-retry-post_empty_1'));
        expect(regenSpy).toHaveBeenCalledWith('post_empty_1');
    });

    test('does not render empty completed fallback when the post has attached files', () => {
        const fileOnlyPost = {
            id: 'post_file_only',
            channel_id: 'ch_dm_1',
            type: 'custom_llmbot',
            message: '',
            file_ids: ['file_1'],
            props: {
                harness_run_id: 'run_file_only',
                harness_thread_id: 'th_1',
                harness_driver: 'codex',
                harness_status: 'completed',
            },
        } as unknown as Post;
        const fileRunDetail: AgentRunDetail = {
            run: {
                id: 'run_file_only',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'completed',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(fileRunDetail);

        renderWithContext(
            <AgentPost post={fileOnlyPost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_file_only: fileRunDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        expect(screen.queryByTestId('agent-post-empty-fallback-post_file_only')).not.toBeInTheDocument();
    });

    test('renders empty_response structured error card with retry action', async () => {
        const failedEmptyPost = {
            id: 'post_failed_empty',
            channel_id: 'ch_dm_1',
            type: 'custom_llmbot',
            message: 'The agent finished without returning a response.',
            props: {
                harness_run_id: 'run_failed_empty',
                harness_thread_id: 'th_1',
                harness_driver: 'codex',
                harness_status: 'failed',
                agent_error: 'The agent finished without returning a response.',
                agent_error_code: 'empty_response',
                agent_error_structured: {
                    code: 'empty_response',
                    title: 'No response returned',
                    description: 'The agent finished without returning a response. You can try running your request again.',
                    recovery_action: 'retry',
                },
            },
        } as unknown as Post;
        const failedRunDetail: AgentRunDetail = {
            run: {
                id: 'run_failed_empty',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'failed',
                error_code: 'empty_response',
                error_message: 'The agent finished without returning a response.',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [],
            requests: [],
        };

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(failedRunDetail);
        const regenSpy = jest.spyOn(Client4, 'regenerateAgentPost').mockResolvedValue({post_id: 'post_failed_empty'} as any);

        renderWithContext(
            <AgentPost post={failedEmptyPost}/>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_failed_empty: failedRunDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        const card = screen.getByTestId('agent-post-error-card-post_failed_empty');
        expect(card).toHaveTextContent('No response returned');
        await userEvent.click(screen.getByTestId('agent-post-error-action-retry-post_failed_empty'));
        expect(regenSpy).toHaveBeenCalledWith('post_failed_empty');
    });

    test('expands command step details with command, exit code, and redacted output and reconciles stale running steps on completed runs', async () => {
        const runDetail: AgentRunDetail = {
            run: {
                id: 'run_1',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'completed',
                started_at: 100,
                completed_at: 200,
                create_at: 100,
            },
            items: [
                {
                    id: 'item_cmd_fail',
                    run_id: 'run_1',
                    ordinal: 1,
                    kind: 'command',
                    status: 'failed',
                    title: 'pytest tests/test_billing.py',
                    payload: {
                        command: 'pytest tests/test_billing.py --token=supersecret123',
                        cwd: '/workspace/app',
                        exit_code: 1,
                        output: 'FAILED test_invoice\nBearer secret_bearer_token_456',
                    },
                    create_at: 101,
                    update_at: 102,
                },
                {
                    id: 'item_cmd_stale_running',
                    run_id: 'run_1',
                    ordinal: 2,
                    kind: 'command',
                    status: 'running',
                    title: 'git status',
                    payload: {
                        command: 'git status',
                        exit_code: 0,
                        output: 'nothing to commit',
                    },
                    create_at: 103,
                    update_at: 104,
                },
            ],
            requests: [],
        };
        const post = {
            ...basePost,
            props: {
                ...basePost.props,
                harness_status: 'completed',
            },
        } as unknown as Post;

        jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue(runDetail);

        renderWithContext(
            <AgentThreadSurfaceContext.Provider value={{hideExecutionControls: true, dockPendingRequests: true, minimalPostChrome: true}}>
                <AgentPost post={post}/>
            </AgentThreadSurfaceContext.Provider>,
            {
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {run_1: runDetail},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                    },
                },
            },
        );

        await userEvent.click(screen.getByTestId('agent-post-steps-toggle-post_ai_1'));
        const list = screen.getByTestId('agent-post-steps-list-post_ai_1');

        // Compact command summary is visible in the row, and the stale running step is reconciled to Done.
        expect(list).toHaveTextContent('Run a command · pytest tests/test_billing.py');
        expect(list).toHaveTextContent('Exit code 1');
        expect(list).toHaveTextContent('Run a command · git status');
        expect(list).not.toHaveTextContent('In progress');

        // Details start collapsed and expand on click with secrets redacted.
        expect(screen.queryByTestId('agent-post-step-details-item_cmd_fail')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-post-step-toggle-item_cmd_fail'));

        const details = screen.getByTestId('agent-post-step-details-item_cmd_fail');
        expect(details).toHaveTextContent('/workspace/app');
        expect(details).toHaveTextContent('pytest tests/test_billing.py --token=[REDACTED]');
        expect(details).toHaveTextContent('FAILED test_invoice');
        expect(details).toHaveTextContent('Bearer [REDACTED]');
        expect(details).not.toHaveTextContent('supersecret123');
        expect(details).not.toHaveTextContent('secret_bearer_token_456');
    });
});
