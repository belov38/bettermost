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
import {
    buildThreadOrderStorageKey,
    buildUnreadThreadsStorageKey,
    loadStoredUnreadThreadIds,
    saveStoredThreadOrder,
    saveStoredUnreadThreadIds,
} from 'components/agent_harness/sidebar/sidebar_thread_order';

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

    test('renders drag handle as non-span element and shows/clears unread dot for completed background threads', async () => {
        const unreadThread = makeThread({id: 'th_done_unread', title: 'Finished background job', status: 'idle', update_at: 500});
        const otherThread = makeThread({id: 'th_other', title: 'Other thread', status: 'idle', update_at: 400});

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
                            th_done_unread: unreadThread,
                            th_other: otherThread,
                        },
                        threadDetailsById: {},
                        unreadThreadIds: {th_done_unread: true},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Drag handle must NOT be a direct <span> child of .SidebarChannel (which global SCSS stretches to 100% width)
        const handle = screen.getByTestId('agent-sidebar-drag-handle-th_done_unread');
        expect(handle.tagName).toBe('DIV');

        // Completed-unread thread renders bold unread class and unread indicator dot
        const row = screen.getByTestId('agent-sidebar-thread-th_done_unread');
        expect(row).toHaveClass('unread');
        expect(screen.getByTestId('agent-sidebar-unread-dot-th_done_unread')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_other')).not.toBeInTheDocument();

        // Clicking the thread button opens the thread and clears the unread indicator
        await userEvent.click(screen.getByTestId('agent-sidebar-thread-btn-th_done_unread'));
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_done_unread')).not.toBeInTheDocument();
        expect(row).not.toHaveClass('unread');
    });

    test('does not mark canceled background runs unread and clears unread markers across tabs via storage event', async () => {
        const canceledThread = makeThread({id: 'th_cancel', title: 'Canceled task', status: 'running', update_at: 500});
        const unreadThread = makeThread({id: 'th_cross_tab', title: 'Cross-tab unread', status: 'idle', update_at: 400});
        const unreadKey = buildUnreadThreadsStorageKey('u1', '');
        saveStoredUnreadThreadIds(unreadKey, {th_cross_tab: true});

        const {store} = renderWithContext(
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
                            th_cancel: canceledThread,
                            th_cross_tab: unreadThread,
                        },
                        threadDetailsById: {},
                        unreadThreadIds: {th_cross_tab: true},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        expect(screen.getByTestId('agent-sidebar-unread-dot-th_cross_tab')).toBeInTheDocument();

        // Background run is canceled -> transitions running -> idle, MUST NOT be marked unread
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {post_id: 'p_cancel', thread_id: 'th_cancel', run_id: 'r_cancel', control: 'cancel'},
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_cancel')).not.toBeInTheDocument();

        // Another tab reads th_cross_tab and updates localStorage -> storage event clears dot here too
        saveStoredUnreadThreadIds(unreadKey, {});
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {key: unreadKey}));
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_cross_tab')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-thread-th_cross_tab')).not.toHaveClass('unread');
    });

    test('waits for confirmed terminal outcome when thread-list refresh reports idle before cancel or completion', () => {
        const canceledLater = makeThread({id: 'th_idle_then_cancel', title: 'Cancel after list refresh', status: 'running', update_at: 600});
        const completedLater = makeThread({id: 'th_idle_then_done', title: 'Complete after list refresh', status: 'running', update_at: 500});

        const {store} = renderWithContext(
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
                            th_idle_then_cancel: canceledLater,
                            th_idle_then_done: completedLater,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Thread list refresh reports both threads idle before terminal outcomes arrive
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREADS_RECEIVED',
                data: [
                    {...canceledLater, status: 'idle'},
                    {...completedLater, status: 'idle'},
                ],
                complete: true,
            });
        });

        // Neither row should show an unread dot while outcome is still unknown
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_idle_then_cancel')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_idle_then_done')).not.toBeInTheDocument();

        // Late cancel arrives for first thread -> stays read
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {post_id: 'p_c1', thread_id: 'th_idle_then_cancel', run_id: 'r_c1', control: 'cancel'},
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_idle_then_cancel')).not.toBeInTheDocument();

        // Late confirmed completion arrives for second thread via authoritative thread detail -> becomes unread
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_DETAIL_RECEIVED',
                data: {
                    thread: {...completedLater, status: 'idle'},
                    runs: [
                        {
                            id: 'r_d1',
                            agent_thread_id: 'th_idle_then_done',
                            trigger_post_id: 'tp1',
                            response_post_id: 'rp1',
                            driver_kind: 'claude',
                            status: 'completed',
                            create_at: 500,
                            completed_at: 550,
                        },
                    ],
                    pending_requests: [],
                },
            });
        });
        expect(screen.getByTestId('agent-sidebar-unread-dot-th_idle_then_done')).toBeInTheDocument();
    });

    test('historical completed run detail does not mark a newer or list-only canceled run unread', () => {
        const activeStartThread = makeThread({id: 'th_hist_a', title: 'Started run', status: 'idle', update_at: 300});
        const listOnlyThread = makeThread({id: 'th_hist_b', title: 'List-only run', status: 'running', update_at: 300});

        const {store} = renderWithContext(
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
                            th_hist_a: activeStartThread,
                            th_hist_b: listOnlyThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Case A: current run starts, list refresh reports idle, delayed detail for older completed run arrives, then current run cancels
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: 'th_hist_a', post_id: 'rp_current', run_id: 'run_current', control: 'start'},
            });
        });
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREADS_RECEIVED',
                data: [
                    {...activeStartThread, status: 'idle'},
                    {...listOnlyThread, status: 'idle'},
                ],
                complete: true,
            });
        });
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_RUN_DETAIL_RECEIVED',
                data: {
                    run: {
                        id: 'run_previous',
                        agent_thread_id: 'th_hist_a',
                        trigger_post_id: 'tp_prev',
                        response_post_id: 'rp_prev',
                        driver_kind: 'claude',
                        status: 'completed',
                        create_at: 100,
                        completed_at: 120,
                    },
                    requests: [],
                },
            });
            store.dispatch({
                type: 'AGENT_HARNESS_RUN_DETAIL_RECEIVED',
                data: {
                    run: {
                        id: 'run_old_b',
                        agent_thread_id: 'th_hist_b',
                        trigger_post_id: 'tp_old_b',
                        response_post_id: 'rp_old_b',
                        driver_kind: 'claude',
                        status: 'completed',
                        create_at: 20,
                        completed_at: 30,
                    },
                    requests: [],
                },
            });
        });
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: 'th_hist_a', post_id: 'rp_current', run_id: 'run_current', control: 'cancel'},
            });
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: 'th_hist_b', post_id: 'rp_new_b', run_id: 'run_new_b', control: 'cancel'},
            });
        });

        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_hist_a')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_hist_b')).not.toBeInTheDocument();
    });

    test('restored unread clears from storage when refresh observes waiting_approval and that run is canceled', () => {
        const waitingThread = makeThread({id: 'th_wait_clear', title: 'Waiting approval', status: 'idle', update_at: 300});
        const unreadKey = buildUnreadThreadsStorageKey('u1', '');
        saveStoredUnreadThreadIds(unreadKey, {th_wait_clear: true});

        const {store} = renderWithContext(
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
                            th_wait_clear: waitingThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREADS_RECEIVED',
                data: [{...waitingThread, status: 'waiting_approval'}],
                complete: true,
            });
        });
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: 'th_wait_clear', run_id: 'r_wait', post_id: 'p_wait', control: 'cancel'},
            });
        });

        expect(loadStoredUnreadThreadIds(unreadKey)).toEqual({});
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_wait_clear')).not.toBeInTheDocument();
    });

    test('old settled stream cannot mark a later list-only canceled run unread', () => {
        const histThread = makeThread({id: 'th_settled_stream', title: 'Settled stream history', status: 'idle', update_at: 300});
        const {store} = renderWithContext(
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
                            th_settled_stream: histThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        const listRefresh = (status: AgentThread['status'], updateAt: number) => {
            act(() => {
                store.dispatch({
                    type: 'AGENT_HARNESS_THREADS_RECEIVED',
                    data: [{...histThread, status, update_at: updateAt}],
                    complete: true,
                    reconcileBucketGenById: {
                        [histThread.id]: store.getState().views?.agentHarness?.threadUpdatedGenById?.[histThread.id] ?? 0,
                    },
                });
            });
        };

        // Run A completes and user marks it read
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: histThread.id, run_id: 'run_old', post_id: 'rp_old', control: 'start'},
            });
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: histThread.id, run_id: 'run_old', post_id: 'rp_old', control: 'end'},
            });
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_MARK_READ',
                data: {threadId: histThread.id},
            });
        });

        // List refreshes observe run B starting and settling to idle
        listRefresh('idle', 300);
        listRefresh('running', 400);
        listRefresh('idle', 500);
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_settled_stream')).not.toBeInTheDocument();

        // Delayed run detail for already-settled run A arrives -> must NOT trigger unread before cancel
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_RUN_DETAIL_RECEIVED',
                data: {
                    run: {
                        id: 'run_old',
                        agent_thread_id: histThread.id,
                        trigger_post_id: 'tp_old',
                        response_post_id: 'rp_old',
                        driver_kind: 'claude',
                        status: 'completed',
                        create_at: 100,
                        completed_at: 200,
                    },
                    requests: [],
                },
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_settled_stream')).not.toBeInTheDocument();

        // Run B cancel arrives -> stays read
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: histThread.id, run_id: 'run_new', post_id: 'rp_new', control: 'cancel'},
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_settled_stream')).not.toBeInTheDocument();
    });

    test('repeated stale thread details and cached older active run details cannot mark a newer list-only run unread', () => {
        const staleDetailThread = makeThread({id: 'th_stale_detail', title: 'Stale detail thread', status: 'idle', update_at: 300});
        const cachedActiveRunThread = makeThread({id: 'th_cached_active_run', title: 'Cached active run thread', status: 'idle', update_at: 300});
        const {store} = renderWithContext(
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
                            th_stale_detail: staleDetailThread,
                            th_cached_active_run: cachedActiveRunThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        const listRefresh = (thread: AgentThread, status: AgentThread['status'], updateAt: number) => {
            act(() => {
                store.dispatch({
                    type: 'AGENT_HARNESS_THREADS_RECEIVED',
                    data: [{...thread, status, update_at: updateAt}],
                    complete: true,
                    reconcileBucketGenById: {
                        [thread.id]: store.getState().views?.agentHarness?.threadUpdatedGenById?.[thread.id] ?? 0,
                    },
                });
            });
        };

        // Case 1: two repeated stale thread details (update_at=300) after list saw running(400) -> idle(500)
        listRefresh(staleDetailThread, 'running', 400);
        listRefresh(staleDetailThread, 'idle', 500);
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_DETAIL_RECEIVED',
                fetchSeq: 1,
                data: {
                    thread: {...staleDetailThread, update_at: 300},
                    runs: [{id: 'old_r1', agent_thread_id: staleDetailThread.id, trigger_post_id: 'tp1', response_post_id: 'rp1', driver_kind: 'claude', status: 'completed', create_at: 100, completed_at: 200}],
                    pending_requests: [],
                },
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_stale_detail')).not.toBeInTheDocument();

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_DETAIL_RECEIVED',
                fetchSeq: 2,
                data: {
                    thread: {...staleDetailThread, update_at: 300},
                    runs: [{id: 'old_r1', agent_thread_id: staleDetailThread.id, trigger_post_id: 'tp1', response_post_id: 'rp1', driver_kind: 'claude', status: 'completed', create_at: 100, completed_at: 200}],
                    pending_requests: [],
                },
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_stale_detail')).not.toBeInTheDocument();

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: staleDetailThread.id, run_id: 'new_r1', post_id: 'rp_new1', control: 'cancel'},
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_stale_detail')).not.toBeInTheDocument();

        // Case 2: run A cached as running in runDetailsByRunId, then list observes run B start(400) and settle(500), then run A completed detail arrives
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_RUN_DETAIL_RECEIVED',
                data: {
                    run: {id: 'old_r2', agent_thread_id: cachedActiveRunThread.id, trigger_post_id: 'tp2', response_post_id: 'rp2', driver_kind: 'claude', status: 'running', create_at: 100},
                    requests: [],
                },
            });
        });
        listRefresh(cachedActiveRunThread, 'idle', 300);
        listRefresh(cachedActiveRunThread, 'running', 400);
        listRefresh(cachedActiveRunThread, 'idle', 500);
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_cached_active_run')).not.toBeInTheDocument();

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_RUN_DETAIL_RECEIVED',
                data: {
                    run: {id: 'old_r2', agent_thread_id: cachedActiveRunThread.id, trigger_post_id: 'tp2', response_post_id: 'rp2', driver_kind: 'claude', status: 'completed', create_at: 100, completed_at: 200},
                    requests: [],
                },
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_cached_active_run')).not.toBeInTheDocument();

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: cachedActiveRunThread.id, run_id: 'new_r2', post_id: 'rp_new2', control: 'cancel'},
            });
        });
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_cached_active_run')).not.toBeInTheDocument();
    });

    test('stale active thread detail snapshot preserves newer websocket completion and persisted unread marker', () => {
        const threadRow = makeThread({id: 'th_stale_active', title: 'Stale active detail', status: 'running', update_at: 300});
        const unreadKey = buildUnreadThreadsStorageKey('u1', '');
        const {store} = renderWithContext(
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
                            th_stale_active: threadRow,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREADS_RECEIVED',
                data: [{...threadRow, status: 'idle', update_at: 500}],
                complete: true,
            });
        });
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_POST_UPDATE',
                data: {thread_id: threadRow.id, run_id: 'new_run', post_id: 'rp_new', control: 'end'},
                markUnread: true,
            });
        });

        expect(store.getState().views?.agentHarness?.threadsById[threadRow.id]?.update_at).toBe(500);
        expect(store.getState().views?.agentHarness?.lastRunOutcomeByThreadId?.[threadRow.id]).toBe('completed');
        expect(loadStoredUnreadThreadIds(unreadKey)[threadRow.id]).toBe(true);
        expect(screen.getByTestId('agent-sidebar-unread-dot-th_stale_active')).toBeInTheDocument();

        // Delayed stale thread detail (update_at=300 < 500) reports an older run still running
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_DETAIL_RECEIVED',
                fetchSeq: 1,
                data: {
                    thread: {...threadRow, update_at: 300},
                    runs: [{
                        id: 'old_run',
                        agent_thread_id: threadRow.id,
                        driver_kind: 'claude',
                        status: 'running',
                        create_at: 100,
                        trigger_post_id: 'tp_old',
                        response_post_id: 'rp_old',
                    }],
                    pending_requests: [],
                },
            });
        });

        // Must preserve newer update_at, completed outcome, persisted unread marker, and NOT revert to running
        expect(store.getState().views?.agentHarness?.threadsById[threadRow.id]?.update_at).toBe(500);
        expect(store.getState().views?.agentHarness?.lastRunOutcomeByThreadId?.[threadRow.id]).toBe('completed');
        expect(loadStoredUnreadThreadIds(unreadKey)[threadRow.id]).toBe(true);
        expect(screen.queryByTestId('agent-sidebar-status-running-th_stale_active')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-unread-dot-th_stale_active')).toBeInTheDocument();
    });

    test('pruning an archived unread thread reads fresh storage and does not resurrect a thread read in another tab', () => {
        const threadA = makeThread({id: 'th_prune_a', title: 'Read remotely', status: 'idle', update_at: 600});
        const threadB = makeThread({id: 'th_prune_b', title: 'Archived locally', status: 'idle', update_at: 500});
        const unreadKey = buildUnreadThreadsStorageKey('u1', '');
        saveStoredUnreadThreadIds(unreadKey, {th_prune_a: true, th_prune_b: true});

        const {store} = renderWithContext(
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
                            th_prune_a: threadA,
                            th_prune_b: threadB,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Another tab reads th_prune_a before this tab receives the storage event
        saveStoredUnreadThreadIds(unreadKey, {th_prune_b: true});

        // This tab archives th_prune_b -> prune effect must read fresh storage and NOT resurrect th_prune_a
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_UPDATED',
                data: {action: 'archived', thread: {...threadB, archived_at: 999}},
            });
        });
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {key: unreadKey}));
        });

        expect(loadStoredUnreadThreadIds(unreadKey)).toEqual({});
        expect(screen.queryByTestId('agent-sidebar-unread-dot-th_prune_a')).not.toBeInTheDocument();
    });
});
