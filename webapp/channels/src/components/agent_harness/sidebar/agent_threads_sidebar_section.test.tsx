// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AgentThread} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';

import {loadIfNecessaryAndSwitchToChannelById} from 'actions/views/channel';
import {openModal} from 'actions/views/modals';
import {selectPostById} from 'actions/views/rhs';

import AgentThreadsSidebarSection from 'components/agent_harness/sidebar/agent_threads_sidebar_section';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';
import {ModalIdentifiers} from 'utils/constants';

jest.mock('actions/views/channel', () => ({
    loadIfNecessaryAndSwitchToChannelById: jest.fn(() => () => Promise.resolve({data: true})),
}));

jest.mock('actions/views/rhs', () => ({
    selectPostById: jest.fn(() => () => Promise.resolve({data: true})),
}));

jest.mock('actions/views/modals', () => ({
    openModal: jest.fn((payload) => ({type: 'MOCK_OPEN_MODAL', payload})),
}));

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
    return {
        id: 'th_1',
        owner_user_id: 'u1',
        environment_id: 'env_1',
        channel_id: 'ch_dm_1',
        root_post_id: 'rp_1',
        bot_user_id: 'bot_1',
        title: 'Refactor auth middleware',
        title_source: 'user',
        driver_kind: 'codex',
        archived_at: 0,
        create_at: 100,
        update_at: 300,
        delete_at: 0,
        ...overrides,
    };
}

describe('components/agent_harness/sidebar/AgentThreadsSidebarSection', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.mocked(loadIfNecessaryAndSwitchToChannelById).mockClear();
        jest.mocked(selectPostById).mockClear();
        jest.mocked(openModal).mockClear();
    });

    test('renders nothing and makes zero API calls when EnableAgentHarness is false', () => {
        const listThreadsSpy = jest.spyOn(Client4, 'listHarnessThreads').mockResolvedValue([]);
        const listProvidersSpy = jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);

        const {container} = renderWithContext(
            <AgentThreadsSidebarSection/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'false'},
                    },
                },
            },
        );

        expect(container).toBeEmptyDOMElement();
        expect(screen.queryByTestId('agent-threads-sidebar-section')).not.toBeInTheDocument();
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(listProvidersSpy).not.toHaveBeenCalled();
    });

    test('renders AGENTS section with statuses, collapse, navigation, new thread modal, archive & unarchive when enabled', async () => {
        const runningThread = makeThread({id: 'th_run', title: 'Running task', channel_id: 'ch_dm_run', root_post_id: 'rp_run', update_at: 400});
        const waitingThread = makeThread({id: 'th_wait', title: 'Waiting approval task', channel_id: 'ch_dm_wait', root_post_id: 'rp_wait', update_at: 300});
        const errorThread = makeThread({id: 'th_err', title: 'Failed task', channel_id: 'ch_dm_err', root_post_id: 'rp_err', update_at: 200});
        const idleThread = makeThread({id: 'th_idle', title: 'Idle task', channel_id: 'ch_dm_idle', root_post_id: 'rp_idle', update_at: 100});
        const archivedThread = makeThread({id: 'th_arch', title: 'Archived task', archived_at: 999, update_at: 50});

        const listThreadsSpy = jest.spyOn(Client4, 'listHarnessThreads').mockImplementation(async (archived = false) => {
            return archived ? [archivedThread] : [runningThread, waitingThread, errorThread, idleThread];
        });
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);
        const archiveSpy = jest.spyOn(Client4, 'archiveHarnessThread').mockResolvedValue({
            ...idleThread,
            archived_at: 1234,
        });
        const unarchiveSpy = jest.spyOn(Client4, 'unarchiveHarnessThread').mockResolvedValue({
            ...archivedThread,
            archived_at: 0,
        });

        renderWithContext(
            <AgentThreadsSidebarSection/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'true'},
                    },
                    channels: {
                        currentChannelId: 'ch_dm_run',
                    },
                    posts: {
                        posts: {
                            post_stream_1: {
                                id: 'post_stream_1',
                                props: {harness_thread_id: 'th_run'},
                            } as unknown as Post,
                        },
                    },
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {
                            post_stream_1: {
                                postId: 'post_stream_1',
                                isReasoningDone: false,
                                isStreaming: true,
                                cancelled: false,
                                updatedAt: 1000,
                            },
                        },
                        runDetailsByRunId: {},
                        runtimeRequestsById: {
                            req_1: {
                                id: 'req_1',
                                run_id: 'run_w',
                                agent_thread_id: 'th_wait',
                                kind: 'approval',
                                status: 'pending',
                                create_at: 1,
                                resolved_at: 0,
                            },
                        },
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {
                            th_run: runningThread,
                            th_wait: waitingThread,
                            th_err: errorThread,
                            th_idle: idleThread,
                        },
                        threadDetailsById: {
                            th_err: {
                                thread: errorThread,
                                runs: [{
                                    id: 'run_err',
                                    agent_thread_id: 'th_err',
                                    driver_kind: 'codex',
                                    status: 'failed',
                                    started_at: 1,
                                    completed_at: 2,
                                    create_at: 1,
                                }],
                                pending_requests: [],
                            },
                        },
                    },
                },
            },
        );

        await waitFor(() => {
            expect(listThreadsSpy).toHaveBeenCalledWith(false);
        });

        expect(screen.getByTestId('agent-threads-sidebar-section')).toBeInTheDocument();
        expect(screen.getByText('AGENTS')).toBeInTheDocument();

        // Verify all 4 status indicators
        expect(screen.getByTestId('agent-sidebar-status-running-th_run')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-status-waiting-th_wait')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-status-error-th_err')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-status-idle-th_idle')).toBeInTheDocument();

        // Clicking a thread navigates to its channel and root post
        await userEvent.click(screen.getByTestId('agent-sidebar-thread-btn-th_wait'));
        await waitFor(() => {
            expect(loadIfNecessaryAndSwitchToChannelById).toHaveBeenCalledWith('ch_dm_wait');
            expect(selectPostById).toHaveBeenCalledWith('rp_wait');
        });

        // Clicking "+" opens the New Agent Thread modal
        await userEvent.click(screen.getByTestId('agent-sidebar-new-thread-btn'));
        expect(openModal).toHaveBeenCalledWith(expect.objectContaining({
            modalId: ModalIdentifiers.AGENT_NEW_THREAD,
        }));

        // Archiving an active thread calls archiveHarnessThread
        await userEvent.click(screen.getByTestId('agent-sidebar-archive-th_idle'));
        await waitFor(() => {
            expect(archiveSpy).toHaveBeenCalledWith('th_idle');
        });

        // Toggling archived view fetches archived threads and allows unarchiving
        await userEvent.click(screen.getByTestId('agent-sidebar-archived-toggle'));
        await waitFor(() => {
            expect(listThreadsSpy).toHaveBeenCalledWith(true);
        });
        expect(screen.getByTestId('agent-sidebar-archived-banner')).toBeInTheDocument();
        expect(await screen.findByTestId('agent-sidebar-thread-th_arch')).toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-sidebar-unarchive-th_arch'));
        await waitFor(() => {
            expect(unarchiveSpy).toHaveBeenCalledWith('th_arch');
        });

        // Collapsing hides the list content
        await userEvent.click(screen.getByTestId('agent-sidebar-collapse-toggle'));
        expect(screen.queryByTestId('agent-sidebar-archived-banner')).not.toBeInTheDocument();
    });
});
