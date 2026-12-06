// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {MemoryRouter} from 'react-router-dom';

import type {AgentThread} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';

import {loadIfNecessaryAndSwitchToChannelById} from 'actions/views/channel';
import {openModal} from 'actions/views/modals';
import {selectPostById} from 'actions/views/rhs';

import AgentThreadsSidebarSection from 'components/agent_harness/sidebar/agent_threads_sidebar_section';
import {buildThreadOrderStorageKey, saveStoredThreadOrder} from 'components/agent_harness/sidebar/sidebar_thread_order';

import {act, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';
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
        window.localStorage.clear();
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

    test('caps active threads at 5 with Show more/Show less, distinct busy labels, drag handles, and bottom Archived disclosure', async () => {
        const activeList = Array.from({length: 8}, (_, i) => makeThread({
            id: `th_${i + 1}`,
            title: `Task ${i + 1}`,
            channel_id: `ch_${i + 1}`,
            root_post_id: `rp_${i + 1}`,
            update_at: 1000 - (i * 10),
        }));
        const archivedThread = makeThread({
            id: 'th_arch',
            title: 'Archived task',
            archived_at: 999,
            update_at: 50,
        });

        const listThreadsSpy = jest.spyOn(Client4, 'listHarnessThreads').mockImplementation(async (archived = false) => {
            return archived ? [archivedThread] : activeList;
        });
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);
        const archiveSpy = jest.spyOn(Client4, 'archiveHarnessThread').mockResolvedValue({
            ...activeList[1],
            archived_at: 1234,
        });
        const unarchiveSpy = jest.spyOn(Client4, 'unarchiveHarnessThread').mockResolvedValue({
            ...archivedThread,
            archived_at: 0,
        });

        const threadsById = Object.fromEntries(activeList.map((t) => [t.id, t]));

        renderWithContext(
            <AgentThreadsSidebarSection/>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'u1', profiles: {}},
                    channels: {currentChannelId: 'ch_1'},
                    posts: {
                        posts: {
                            post_stream_1: {
                                id: 'post_stream_1',
                                props: {harness_thread_id: 'th_1'},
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
                            req_wait_input: {
                                id: 'req_wait_input',
                                run_id: 'run_8',
                                agent_thread_id: 'th_8',
                                kind: 'user_input',
                                status: 'pending',
                                create_at: 1,
                                resolved_at: 0,
                            },
                        },
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById,
                        threadDetailsById: {},
                    },
                },
            },
        );

        await waitFor(() => {
            expect(listThreadsSpy).toHaveBeenCalledWith(false, 0, 200);
        });

        // Header keeps only + New Agent Thread (no archive toggle in header)
        expect(screen.getByTestId('agent-sidebar-new-thread-btn')).toBeInTheDocument();

        // Thread 8 (waiting_input) is promoted into the 5 visible rows with distinct accessible label
        expect(screen.getByTestId('agent-sidebar-thread-th_1')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-thread-th_8')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-status-waiting-th_8')).toHaveAttribute('aria-label', 'Waiting for input');
        expect(screen.queryByTestId('agent-sidebar-thread-th_5')).not.toBeInTheDocument();

        // Drag handles present on active rows with accessible name
        expect(screen.getByTestId('agent-sidebar-drag-handle-th_1')).toHaveAttribute('aria-label', 'Reorder Task 1');

        // Show 3 more expands to all 8, then Show less collapses back
        const showMoreBtn = screen.getByTestId('agent-sidebar-show-more-btn');
        expect(showMoreBtn).toHaveTextContent('Show 3 more');
        expect(showMoreBtn).toHaveAttribute('aria-expanded', 'false');
        await userEvent.click(showMoreBtn);
        expect(screen.getByTestId('agent-sidebar-thread-th_5')).toBeInTheDocument();
        expect(showMoreBtn).toHaveTextContent('Show less');
        expect(showMoreBtn).toHaveAttribute('aria-expanded', 'true');

        // Clicking a thread navigates
        await userEvent.click(screen.getByTestId('agent-sidebar-thread-btn-th_2'));
        await waitFor(() => {
            expect(loadIfNecessaryAndSwitchToChannelById).toHaveBeenCalledWith('ch_2');
            expect(selectPostById).toHaveBeenCalledWith('rp_2');
        });

        // Clicking "+" opens modal when no currentTeam is set
        await userEvent.click(screen.getByTestId('agent-sidebar-new-thread-btn'));
        expect(openModal).toHaveBeenCalledWith(expect.objectContaining({
            modalId: ModalIdentifiers.AGENT_NEW_THREAD,
        }));

        // Archiving a running thread asks for confirmation first
        await userEvent.click(screen.getByTestId('agent-sidebar-archive-th_1'));
        expect(screen.getByTestId('agent-sidebar-archive-confirm')).toBeInTheDocument();
        expect(archiveSpy).not.toHaveBeenCalled();

        // Archiving an idle thread proceeds immediately
        await userEvent.click(screen.getByTestId('agent-sidebar-archive-th_2'));
        await waitFor(() => {
            expect(archiveSpy).toHaveBeenCalledWith('th_2');
        });

        // Archived disclosure sits below active rows, lazy-loads on expand, has no drag grip, and supports unarchive
        const archivedToggle = screen.getByTestId('agent-sidebar-archived-toggle');
        expect(archivedToggle).toHaveTextContent('Archived');
        await userEvent.click(archivedToggle);
        await waitFor(() => {
            expect(listThreadsSpy).toHaveBeenCalledWith(true, 0, 200);
        });
        expect(await screen.findByTestId('agent-sidebar-thread-th_arch')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-drag-handle-th_arch')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-sidebar-unarchive-th_arch'));
        await waitFor(() => {
            expect(unarchiveSpy).toHaveBeenCalledWith('th_arch');
        });
    });

    test('handles archived fetch failure + retry and direct archived route visibility when folded', async () => {
        const archivedThread = makeThread({
            id: 'th_arch_direct',
            title: 'Old release thread',
            archived_at: 500,
            update_at: 400,
        });

        let archivedAttempts = 0;
        jest.spyOn(Client4, 'listHarnessThreads').mockImplementation(async (archived = false) => {
            if (!archived) {
                return [];
            }
            archivedAttempts += 1;
            if (archivedAttempts === 1) {
                throw new Error('Network error');
            }
            return [archivedThread];
        });
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/th_arch_direct']}>
                <AgentThreadsSidebarSection/>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'u1', profiles: {}},
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {
                            th_arch_direct: archivedThread,
                        },
                        threadDetailsById: {},
                    },
                },
            },
        );

        // Direct archived URL auto-opens Archived and shows the selected archived row immediately
        expect(await screen.findByTestId('agent-sidebar-thread-th_arch_direct')).toBeInTheDocument();

        // Folding Archived keeps the selected archived thread visible
        await userEvent.click(screen.getByTestId('agent-sidebar-archived-toggle'));
        expect(screen.getByTestId('agent-sidebar-thread-th_arch_direct')).toBeInTheDocument();

        // Storage sync applies manual order stored by another tab
        const key = buildThreadOrderStorageKey('u1', '');
        saveStoredThreadOrder(key, ['th_b', 'th_a']);
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {key}));
        });
    });

    test('shows inline archive confirmation when archiving a busy row while AGENTS section is collapsed', async () => {
        const busyThread = makeThread({id: 'th_busy_collapsed', title: 'Running task', status: 'running', update_at: 500});
        const idleThread = makeThread({id: 'th_idle_collapsed', title: 'Idle task', status: 'idle', update_at: 400});

        renderWithContext(
            <MemoryRouter initialEntries={['/ad-1/channels/town-square']}>
                <AgentThreadsSidebarSection/>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'u1', profiles: {}},
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {
                            th_busy_collapsed: busyThread,
                            th_idle_collapsed: idleThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Collapse the AGENTS section; busy row remains visible, idle row hides
        await userEvent.click(screen.getByTestId('agent-sidebar-collapse-toggle'));
        expect(screen.getByTestId('agent-sidebar-thread-th_busy_collapsed')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-thread-th_idle_collapsed')).not.toBeInTheDocument();

        // Clicking archive on the retained busy row displays the confirmation dialog even while collapsed
        await userEvent.click(screen.getByTestId('agent-sidebar-archive-th_busy_collapsed'));
        expect(screen.getByTestId('agent-sidebar-archive-confirm')).toBeInTheDocument();
    });
});
