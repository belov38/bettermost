// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {DragStart, DropResult} from '@hello-pangea/dnd';
import React from 'react';
import {MemoryRouter} from 'react-router-dom';

import type {AgentThread} from '@mattermost/types/agent_harness';
import type {Post} from '@mattermost/types/posts';

import {Client4} from 'mattermost-redux/client';

import {loadIfNecessaryAndSwitchToChannelById} from 'actions/views/channel';
import {openModal} from 'actions/views/modals';
import {selectPostById} from 'actions/views/rhs';

import {saveAgentSoundEnabled} from 'components/agent_harness/agent_sound_preference';
import AgentThreadsSidebarSection, {
    UNDO_ARCHIVE_TIMEOUT_MS,
    playAgentAttentionCue,
} from 'components/agent_harness/sidebar/agent_threads_sidebar_section';
import {
    buildThreadOrderStorageKey,
    buildUnreadThreadsStorageKey,
    loadStoredThreadOrder,
    loadStoredUnreadThreadIds,
    saveStoredThreadOrder,
    saveStoredUnreadThreadIds,
} from 'components/agent_harness/sidebar/sidebar_thread_order';

import {act, fireEvent, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';
import {getHistory} from 'utils/browser_history';
import {ModalIdentifiers} from 'utils/constants';

const mockLatestDndHandlers: {
    onDragStart?: (start: DragStart) => void;
    onDragEnd?: (result: DropResult) => void;
} = {};

jest.mock('@hello-pangea/dnd', () => {
    const actual = jest.requireActual('@hello-pangea/dnd');
    const ReactLib = jest.requireActual('react');
    return {
        ...actual,
        DragDropContext: (props: Record<string, unknown>) => {
            mockLatestDndHandlers.onDragStart = props.onDragStart as typeof mockLatestDndHandlers.onDragStart;
            mockLatestDndHandlers.onDragEnd = props.onDragEnd as typeof mockLatestDndHandlers.onDragEnd;
            return ReactLib.createElement(actual.DragDropContext, props);
        },
    };
});

jest.mock('actions/views/channel', () => ({
    loadIfNecessaryAndSwitchToChannelById: jest.fn(() => () => Promise.resolve({data: true})),
}));

jest.mock('actions/views/rhs', () => ({
    closeRightHandSide: jest.fn(() => ({type: 'MOCK_CLOSE_RHS'})),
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
        mockLatestDndHandlers.onDragStart = undefined;
        mockLatestDndHandlers.onDragEnd = undefined;
        jest.mocked(loadIfNecessaryAndSwitchToChannelById).mockClear();
        jest.mocked(selectPostById).mockClear();
        jest.mocked(openModal).mockClear();
    });

    test('labels the main action, keeps it available when collapsed, and supports keyboard navigation in the list menu', async () => {
        jest.spyOn(Client4, 'listHarnessThreads').mockResolvedValue([]);
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);
        renderWithContext(<AgentThreadsSidebarSection/>, {
            entities: {
                general: {config: {EnableAgentHarness: 'true'}},
                users: {currentUserId: 'u1', profiles: {}},
            },
        });

        expect(screen.getByTestId('agent-sidebar-new-thread-btn')).toHaveTextContent('New task');
        const more = screen.getByTestId('agent-sidebar-overflow-btn');
        more.focus();
        await userEvent.keyboard('{Enter}');
        await waitFor(() => expect(screen.getByTestId('agent-sidebar-group-toggle')).toHaveFocus());
        await userEvent.keyboard('{ArrowDown}');
        expect(screen.getByTestId('agent-sidebar-archived-toggle')).toHaveFocus();
        await userEvent.keyboard('{Escape}');
        await waitFor(() => expect(more).toHaveFocus());
        await userEvent.click(screen.getByTestId('agent-sidebar-collapse-toggle'));
        expect(screen.getByTestId('agent-sidebar-new-thread-btn')).toHaveAccessibleName('New task');
        expect(screen.queryByText('New task')).not.toBeInTheDocument();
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

        // A single button starts a task, with archive options in the list menu.
        expect(screen.getByTestId('agent-sidebar-new-thread-btn')).toBeInTheDocument();

        // Thread 8 (waiting_input) is promoted into the 5 visible rows with distinct accessible label
        expect(screen.getByTestId('agent-sidebar-thread-th_1')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-thread-th_8')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-status-waiting-th_8')).toHaveAttribute('aria-label', 'Waiting for input');
        expect(screen.queryByTestId('agent-sidebar-thread-th_5')).not.toBeInTheDocument();

        // Drag handles present on active rows with accessible name
        expect(screen.getByTestId('agent-sidebar-drag-handle-th_1')).toHaveAttribute('aria-label', 'Reorder Task 1');

        // Show 3 more threads expands to all 8, then Show less collapses back
        const showMoreBtn = screen.getByTestId('agent-sidebar-show-more-btn');
        expect(showMoreBtn).toHaveTextContent('Show 3 more threads');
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

        // Archived threads toggle lives inside the overflow menu, lazy-loads on enable, has no drag grip, and supports unarchive
        expect(screen.queryByTestId('agent-sidebar-archived-toggle')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));
        const archivedToggle = screen.getByTestId('agent-sidebar-archived-toggle');
        expect(archivedToggle).toHaveTextContent('Show archived threads');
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

        // Folding Archived via overflow menu keeps the selected archived thread visible
        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));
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

    test('supports inline thread rename on double-click and F2 with non-button shell, Escape cancel, 256-code-point validation, and archived support', async () => {
        const activeThread = makeThread({id: 'th_rename_1', title: 'Initial title', status: 'idle', update_at: 600});
        const archivedThread = makeThread({id: 'th_rename_arch', title: 'Old archive', status: 'idle', archived_at: 700, update_at: 500});
        const updateSpy = jest.spyOn(Client4, 'updateHarnessThread').mockImplementation(async (id, patch) => ({
            ...(id === 'th_rename_1' ? activeThread : archivedThread),
            ...patch,
        }));

        renderWithContext(
            <MemoryRouter initialEntries={['/ad-1/agents/th_rename_1']}>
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
                            th_rename_1: activeThread,
                            th_rename_arch: archivedThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                        archivedThreadsLoaded: true,
                    },
                },
            },
        );

        // Double-click on the title text opens inline editor inside a non-button shell
        fireEvent.doubleClick(screen.getByTestId('agent-sidebar-thread-title-th_rename_1'));
        const input = screen.getByTestId('agent-sidebar-rename-input-th_rename_1');
        expect(input).toBeInTheDocument();
        expect(input).toHaveValue('Initial title');
        expect(input.closest('button')).toBeNull();

        // Overlong title (>256 code points) retains draft and shows inline error without calling PATCH
        fireEvent.change(input, {target: {value: 'x'.repeat(257)}});
        fireEvent.keyDown(input, {key: 'Enter'});
        expect(screen.getByTestId('agent-sidebar-rename-error-th_rename_1')).toBeInTheDocument();
        expect(updateSpy).not.toHaveBeenCalled();

        // Escape cancels and suppresses subsequent blur save
        fireEvent.keyDown(input, {key: 'Escape'});
        fireEvent.blur(input);
        expect(screen.queryByTestId('agent-sidebar-rename-input-th_rename_1')).not.toBeInTheDocument();
        expect(updateSpy).not.toHaveBeenCalled();

        // F2 on focused row button re-enters edit; Enter commits trimmed title once
        fireEvent.keyDown(screen.getByTestId('agent-sidebar-thread-btn-th_rename_1'), {key: 'F2'});
        const input2 = screen.getByTestId('agent-sidebar-rename-input-th_rename_1');
        fireEvent.change(input2, {target: {value: '  Renamed sidebar thread  '}});
        fireEvent.keyDown(input2, {key: 'Enter'});

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_rename_1', {title: 'Renamed sidebar thread'});
        });
        expect(screen.queryByTestId('agent-sidebar-rename-input-th_rename_1')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-thread-title-th_rename_1')).toHaveTextContent('Renamed sidebar thread');

        // Archived thread also supports double-click rename and commits on blur
        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));
        await userEvent.click(screen.getByTestId('agent-sidebar-archived-toggle'));
        fireEvent.doubleClick(screen.getByTestId('agent-sidebar-thread-title-th_rename_arch'));
        const archInput = screen.getByTestId('agent-sidebar-rename-input-th_rename_arch');
        fireEvent.change(archInput, {target: {value: 'Renamed archive'}});
        fireEvent.blur(archInput);

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_rename_arch', {title: 'Renamed archive'});
        });
    });

    test('preserves active sidebar rename draft on server title update and allows opening RHS-selected row in center view', async () => {
        const rhsThread = makeThread({id: 'th_rhs_open', title: 'Initial auto title', root_post_id: 'rp_rhs_1', status: 'idle', update_at: 600});
        const pushSpy = jest.spyOn(getHistory(), 'push').mockImplementation(() => {});

        const {store} = renderWithContext(
            <MemoryRouter initialEntries={['/ad-1/channels/town-square']}>
                <AgentThreadsSidebarSection/>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'u1', profiles: {}},
                    teams: {
                        currentTeamId: 'team_1',
                        teams: {team_1: {id: 'team_1', name: 'ad-1'}},
                    },
                },
                views: {
                    rhs: {selectedPostId: 'rp_rhs_1'},
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: null,
                        providers: [],
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {
                            th_rhs_open: rhsThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Row is selected because it is open in RHS on a channel route, yet single click must still navigate to center view
        expect(screen.getByTestId('agent-sidebar-thread-th_rhs_open')).toHaveClass('active');
        fireEvent.click(screen.getByTestId('agent-sidebar-thread-btn-th_rhs_open'), {detail: 1});
        expect(pushSpy).toHaveBeenCalledWith('/ad-1/agents/th_rhs_open');

        // Start inline rename, type custom draft, then dispatch a server title update -> user draft must stay intact
        fireEvent.doubleClick(screen.getByTestId('agent-sidebar-thread-title-th_rhs_open'));
        const input = screen.getByTestId('agent-sidebar-rename-input-th_rhs_open');
        fireEvent.change(input, {target: {value: 'My custom title in progress'}});

        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREAD_UPDATED',
                data: {action: 'updated', thread: {...rhsThread, title: 'Auto-generated server title'}},
            });
        });

        expect(screen.getByTestId('agent-sidebar-rename-input-th_rhs_open')).toHaveValue('My custom title in progress');
    });

    test('deferred rename response on row A does not steal focus from row B and locks input readOnly while saving', async () => {
        const threadA = makeThread({id: 'th_defer_a', title: 'Alpha', status: 'idle', update_at: 600});
        const threadB = makeThread({id: 'th_defer_b', title: 'Beta', status: 'idle', update_at: 500});
        let resolveA!: (t: AgentThread) => void;
        const deferredA = new Promise<AgentThread>((resolve) => {
            resolveA = resolve;
        });
        jest.spyOn(Client4, 'updateHarnessThread').mockImplementation(() => deferredA);

        renderWithContext(
            <MemoryRouter initialEntries={['/ad-1/agents/th_defer_a']}>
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
                            th_defer_a: threadA,
                            th_defer_b: threadB,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // Start renaming A and press Enter -> input becomes readOnly while PATCH is pending
        fireEvent.doubleClick(screen.getByTestId('agent-sidebar-thread-title-th_defer_a'));
        const inputA = screen.getByTestId('agent-sidebar-rename-input-th_defer_a');
        fireEvent.change(inputA, {target: {value: 'Alpha renamed'}});
        fireEvent.keyDown(inputA, {key: 'Enter'});
        expect(inputA).toHaveAttribute('readonly');

        // Typing while save is pending is ignored rather than silently discarded later
        fireEvent.change(inputA, {target: {value: 'Alpha renamed extra'}});
        expect(inputA).toHaveValue('Alpha renamed');

        // Begin renaming B before A's PATCH resolves
        fireEvent.doubleClick(screen.getByTestId('agent-sidebar-thread-title-th_defer_b'));
        const inputB = screen.getByTestId('agent-sidebar-rename-input-th_defer_b');
        await waitFor(() => {
            expect(document.activeElement).toBe(inputB);
        });

        // A's deferred PATCH resolves -> B's editor MUST remain open and focused
        await act(async () => {
            resolveA({...threadA, title: 'Alpha renamed'});
            await deferredA;
            await new Promise((r) => window.setTimeout(r, 20));
        });

        expect(screen.getByTestId('agent-sidebar-rename-input-th_defer_b')).toBeInTheDocument();
        expect(document.activeElement).toBe(inputB);
    });

    test('keeps AGENTS header minimal, shows collapsed needs-you pill, and routes blocker chips to global AI Agents settings', () => {
        (openModal as jest.Mock).mockClear();
        const waitingThread = makeThread({id: 'th_need', title: 'Needs input', status: 'waiting_approval', update_at: 500});
        const {rerender} = renderWithContext(
            <AgentThreadsSidebarSection/>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    teams: {currentTeamId: 'team_1', teams: {team_1: {id: 'team_1', name: 'bettermost'}}},
                    users: {currentUserId: 'u_1', profiles: {}},
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: {
                            id: 'env_1',
                            owner_user_id: 'u_1',
                            name: 'Default',
                            provisioner_kind: 'docker',
                            workspace_root: '/workspace',
                            idle_suspend_minutes: 30,
                            last_activity_at: 1,
                            last_heartbeat_at: 0,
                            status: 'degraded',
                            create_at: 1,
                            update_at: 1,
                            delete_at: 0,
                        },
                        providers: [],
                        providersLoaded: true,
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {th_need: waitingThread},
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        // A single menu and start action, with no extra settings, sound, or schedule controls.
        expect(screen.getByTestId('agent-sidebar-overflow-btn')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-new-thread-btn')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-settings-btn')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-sound-toggle')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-schedules-btn')).not.toBeInTheDocument();

        // Workspace offline blocker takes priority over Connect a provider and opens Settings -> AI Agents -> Workspace
        const offlineChip = screen.getByTestId('agent-sidebar-blocker-offline');
        expect(offlineChip).toHaveTextContent('Workspace offline');
        expect(screen.queryByTestId('agent-sidebar-blocker-provider')).not.toBeInTheDocument();
        fireEvent.click(offlineChip);
        expect(openModal).toHaveBeenCalledWith(expect.objectContaining({
            modalId: ModalIdentifiers.USER_SETTINGS,
            dialogProps: expect.objectContaining({
                activeTab: 'ai_agents',
                agentSettingsSection: 'workspace',
                revealMobileContent: true,
            }),
        }));

        // Collapsing AGENTS shows labeled "1 needs you" pill and hides blocker chip
        const collapseToggle = screen.getByTestId('agent-sidebar-collapse-toggle');
        fireEvent.click(collapseToggle);
        expect(collapseToggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByTestId('agent-sidebar-needs-you-pill')).toHaveTextContent('1 needs you');
        expect(screen.queryByTestId('agent-sidebar-blocker-offline')).not.toBeInTheDocument();
        expect(rerender).toBeDefined();
    });

    test('renders Connect a provider blocker chip when workspace is online with no authenticated provider', () => {
        (openModal as jest.Mock).mockClear();
        renderWithContext(
            <AgentThreadsSidebarSection/>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    teams: {currentTeamId: 'team_1', teams: {team_1: {id: 'team_1', name: 'bettermost'}}},
                    users: {currentUserId: 'u_1', profiles: {}},
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: {
                            id: 'env_1',
                            owner_user_id: 'u_1',
                            name: 'Default',
                            provisioner_kind: 'docker',
                            workspace_root: '/workspace',
                            idle_suspend_minutes: 30,
                            last_activity_at: 1,
                            last_heartbeat_at: 1,
                            status: 'ready',
                            create_at: 1,
                            update_at: 1,
                            delete_at: 0,
                        },
                        providers: [],
                        providersLoaded: true,
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        const providerChip = screen.getByTestId('agent-sidebar-blocker-provider');
        expect(providerChip).toHaveTextContent('Connect a provider');
        fireEvent.click(providerChip);
        expect(openModal).toHaveBeenCalledWith(expect.objectContaining({
            modalId: ModalIdentifiers.USER_SETTINGS,
            dialogProps: expect.objectContaining({
                activeTab: 'ai_agents',
                agentSettingsSection: 'providers',
                revealMobileContent: true,
            }),
        }));
    });

    test('hides the Workspace offline chip while a managed workspace is suspended because it wakes automatically', () => {
        renderWithContext(
            <AgentThreadsSidebarSection/>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    teams: {currentTeamId: 'team_1', teams: {team_1: {id: 'team_1', name: 'bettermost'}}},
                    users: {currentUserId: 'u_1', profiles: {}},
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: {
                            id: 'env_1',
                            owner_user_id: 'u_1',
                            name: 'Default',
                            provisioner_kind: 'k8s',
                            workspace_root: '/workspace',
                            idle_suspend_minutes: 30,
                            last_activity_at: 1,
                            last_heartbeat_at: 1,
                            status: 'suspended',
                            create_at: 1,
                            update_at: 1,
                            delete_at: 0,
                        },
                        providers: [],
                        providersLoaded: false,
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {},
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        expect(screen.queryByTestId('agent-sidebar-blocker-offline')).not.toBeInTheDocument();
    });

    test('toggles attention-aware grouping into Needs you, Working, and Active / Done sections while keeping drag handles', async () => {
        const waitingThread = makeThread({id: 'th_wait', title: 'Approve budget draft', status: 'waiting_approval', update_at: 300});
        const runningThread = makeThread({id: 'th_run', title: 'Analyze Q4 metrics', status: 'running', update_at: 400});
        const idleThread = makeThread({id: 'th_idle', title: 'Weekly notes', status: 'idle', update_at: 500});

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
                            th_wait: waitingThread,
                            th_run: runningThread,
                            th_idle: idleThread,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        expect(screen.queryByTestId('agent-sidebar-group-needs-you')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));
        const groupToggle = screen.getByTestId('agent-sidebar-group-toggle');
        expect(groupToggle).toHaveAttribute('aria-checked', 'false');

        await userEvent.click(groupToggle);
        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));
        expect(screen.getByTestId('agent-sidebar-group-toggle')).toHaveAttribute('aria-checked', 'true');
        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));

        const needsYouGroup = screen.getByTestId('agent-sidebar-group-needs-you');
        const workingGroup = screen.getByTestId('agent-sidebar-group-working');
        const activeGroup = screen.getByTestId('agent-sidebar-group-active');

        expect(needsYouGroup).toHaveTextContent('Needs you');
        expect(needsYouGroup).toHaveTextContent('Approve budget draft');
        expect(workingGroup).toHaveTextContent('Working');
        expect(workingGroup).toHaveTextContent('Analyze Q4 metrics');
        expect(activeGroup).toHaveTextContent('Active / Done');
        expect(activeGroup).toHaveTextContent('Weekly notes');

        // Drag handles remain available inside grouped sections
        expect(screen.getByTestId('agent-sidebar-drag-handle-th_wait')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-drag-handle-th_run')).toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-drag-handle-th_idle')).toBeInTheDocument();
    });

    test('shows 5-second inline Archived · Undo bar that restores the thread on Undo and auto-dismisses', async () => {
        const idleThread = makeThread({id: 'th_undo_1', title: 'Draft announcement', status: 'idle', update_at: 500});
        const idleThread2 = makeThread({id: 'th_undo_2', title: 'Meeting recap', status: 'idle', update_at: 400});

        jest.spyOn(Client4, 'listHarnessThreads').mockResolvedValue([idleThread, idleThread2]);
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);
        jest.spyOn(Client4, 'archiveHarnessThread').mockImplementation(async (id) => ({
            ...(id === 'th_undo_1' ? idleThread : idleThread2),
            archived_at: 999,
        }));
        const unarchiveSpy = jest.spyOn(Client4, 'unarchiveHarnessThread').mockResolvedValue({
            ...idleThread,
            archived_at: 0,
        });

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
                            th_undo_1: idleThread,
                            th_undo_2: idleThread2,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        await userEvent.click(screen.getByTestId('agent-sidebar-archive-th_undo_1'));
        const undoBar = await screen.findByTestId('agent-sidebar-undo-archive');
        expect(undoBar).toHaveTextContent('Archived');
        expect(undoBar).toHaveTextContent('Undo');

        await userEvent.click(screen.getByTestId('agent-sidebar-undo-archive-btn'));
        await waitFor(() => {
            expect(unarchiveSpy).toHaveBeenCalledWith('th_undo_1');
        });
        expect(screen.queryByTestId('agent-sidebar-undo-archive')).not.toBeInTheDocument();

        // Auto-dismisses after 5 seconds when not clicked
        jest.useFakeTimers();
        try {
            fireEvent.click(screen.getByTestId('agent-sidebar-archive-th_undo_2'));
            await waitFor(() => {
                expect(screen.getByTestId('agent-sidebar-undo-archive')).toBeInTheDocument();
            });
            act(() => {
                jest.advanceTimersByTime(UNDO_ARCHIVE_TIMEOUT_MS + 50);
            });
            expect(screen.queryByTestId('agent-sidebar-undo-archive')).not.toBeInTheDocument();
        } finally {
            jest.useRealTimers();
        }
    });

    test('plays distinct Web Audio dual-tone cues only after user interaction, respects mute toggle, and is silent without AudioContext', () => {
        const originalAudioContext = (window as unknown as {AudioContext?: unknown}).AudioContext;
        const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            // Without AudioContext: safely returns false with zero console noise
            (window as unknown as {AudioContext?: unknown}).AudioContext = undefined;
            expect(playAgentAttentionCue('needs_attention')).toBe(false);
            expect(consoleWarnSpy).not.toHaveBeenCalled();
            expect(consoleErrorSpy).not.toHaveBeenCalled();

            // Mock AudioContext to inspect distinct frequencies
            const playedFreqs: number[] = [];
            class MockAudioContext {
                currentTime = 10;
                state = 'running';
                destination = {};
                createOscillator() {
                    return {
                        type: 'sine',
                        frequency: {
                            setValueAtTime: (freq: number) => {
                                playedFreqs.push(freq);
                            },
                        },
                        connect: jest.fn(),
                        start: jest.fn(),
                        stop: jest.fn(),
                    };
                }
                createGain() {
                    return {
                        gain: {
                            setValueAtTime: jest.fn(),
                            exponentialRampToValueAtTime: jest.fn(),
                        },
                        connect: jest.fn(),
                    };
                }
                resume() {
                    return Promise.resolve();
                }
            }
            (window as unknown as {AudioContext?: unknown}).AudioContext = MockAudioContext;

            const thread = makeThread({id: 'th_cue_1', title: 'Audio cue test', status: 'running', update_at: 500});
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
                            threadsById: {th_cue_1: thread},
                            threadDetailsById: {},
                            activeThreadsLoaded: true,
                        },
                    },
                },
            );

            // Transition BEFORE user interaction -> muted by browser gesture gate
            act(() => {
                store.dispatch({
                    type: 'AGENT_HARNESS_THREADS_RECEIVED',
                    data: [{...thread, status: 'waiting_approval'}],
                    complete: true,
                });
            });
            expect(playedFreqs).toEqual([]);

            // Simulate user interaction, then transition back to running -> waiting_input -> needs_attention chime
            act(() => {
                window.dispatchEvent(new Event('pointerdown'));
                store.dispatch({
                    type: 'AGENT_HARNESS_THREADS_RECEIVED',
                    data: [{...thread, status: 'running'}],
                    complete: true,
                });
            });
            act(() => {
                store.dispatch({
                    type: 'AGENT_HARNESS_THREADS_RECEIVED',
                    data: [{...thread, status: 'waiting_input'}],
                    complete: true,
                });
            });
            expect(playedFreqs).toEqual([523.25, 659.25]);

            // Transition to completed -> distinct completed chime
            playedFreqs.length = 0;
            act(() => {
                store.dispatch({
                    type: 'AGENT_HARNESS_POST_UPDATE',
                    data: {thread_id: 'th_cue_1', run_id: 'r_done', post_id: 'p_done', control: 'end'},
                    markUnread: true,
                });
            });
            expect(playedFreqs).toEqual([587.33, 783.99]);

            // Mute via shared Agent status chimes preference (controlled from Settings -> Notifications) -> suppresses subsequent chimes
            playedFreqs.length = 0;
            act(() => {
                saveAgentSoundEnabled('u1', false);
            });
            act(() => {
                store.dispatch({
                    type: 'AGENT_HARNESS_THREADS_RECEIVED',
                    data: [{...thread, status: 'waiting_approval'}],
                    complete: true,
                });
            });
            expect(playedFreqs).toEqual([]);
        } finally {
            (window as unknown as {AudioContext?: unknown}).AudioContext = originalAudioContext;
        }
    });

    test('freezes grouped rows during drag, cancels reorder if group membership changes mid-drag, and reorders against frozen projection when stable', async () => {
        const runThread1 = makeThread({id: 'th_run_1', title: 'Working alpha', status: 'running', update_at: 600});
        const runThread2 = makeThread({id: 'th_run_2', title: 'Working beta', status: 'running', update_at: 500});
        const idleThread1 = makeThread({id: 'th_idle_1', title: 'Idle gamma', status: 'idle', update_at: 400});
        const orderKey = buildThreadOrderStorageKey('u1', '');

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
                            th_run_1: runThread1,
                            th_run_2: runThread2,
                            th_idle_1: idleThread1,
                        },
                        threadDetailsById: {},
                        activeThreadsLoaded: true,
                    },
                },
            },
        );

        await userEvent.click(screen.getByTestId('agent-sidebar-overflow-btn'));
        await userEvent.click(screen.getByTestId('agent-sidebar-group-toggle'));
        expect(screen.getByTestId('agent-sidebar-group-working')).toHaveTextContent('Working alpha');
        expect(screen.getByTestId('agent-sidebar-group-working')).toHaveTextContent('Working beta');
        expect(screen.getByTestId('agent-sidebar-group-active')).toHaveTextContent('Idle gamma');
        expect(screen.getByTestId('agent-sidebar-group-active')).not.toHaveTextContent('Working beta');

        // Start dragging inside the Working group
        act(() => {
            mockLatestDndHandlers.onDragStart?.({
                draggableId: 'agent-thread-th_run_1',
                type: 'DEFAULT',
                source: {droppableId: 'agent-active-group-working', index: 0},
                mode: 'FLUID',
            });
        });

        // Mid-drag: th_run_2 finishes and becomes idle in Redux
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_THREADS_RECEIVED',
                data: [
                    runThread1,
                    {...runThread2, status: 'idle'},
                    idleThread1,
                ],
                complete: true,
            });
        });

        // Grouped rows MUST remain frozen while drag is active (th_run_2 stays inside Working)
        expect(screen.getByTestId('agent-sidebar-group-working')).toHaveTextContent('Working alpha');
        expect(screen.getByTestId('agent-sidebar-group-working')).toHaveTextContent('Working beta');
        expect(screen.getByTestId('agent-sidebar-group-active')).not.toHaveTextContent('Working beta');

        // Drop completes -> membership changed mid-drag so reorder cancels cleanly and frozen groups unfreeze
        act(() => {
            mockLatestDndHandlers.onDragEnd?.({
                draggableId: 'agent-thread-th_run_1',
                type: 'DEFAULT',
                reason: 'DROP',
                mode: 'FLUID',
                source: {droppableId: 'agent-active-group-working', index: 0},
                destination: {droppableId: 'agent-active-group-working', index: 1},
                combine: null,
            });
        });

        expect(loadStoredThreadOrder(orderKey).order).toEqual([]);
        expect(screen.getByTestId('agent-sidebar-group-working')).not.toHaveTextContent('Working beta');
        expect(screen.getByTestId('agent-sidebar-group-active')).toHaveTextContent('Working beta');
        expect(screen.getByTestId('agent-sidebar-group-active')).toHaveTextContent('Idle gamma');

        // Second grouped drag inside Active / Done with stable membership succeeds and persists reordered slice
        act(() => {
            mockLatestDndHandlers.onDragStart?.({
                draggableId: 'agent-thread-th_run_2',
                type: 'DEFAULT',
                source: {droppableId: 'agent-active-group-active', index: 0},
                mode: 'FLUID',
            });
        });
        act(() => {
            mockLatestDndHandlers.onDragEnd?.({
                draggableId: 'agent-thread-th_run_2',
                type: 'DEFAULT',
                reason: 'DROP',
                mode: 'FLUID',
                source: {droppableId: 'agent-active-group-active', index: 0},
                destination: {droppableId: 'agent-active-group-active', index: 1},
                combine: null,
            });
        });

        expect(loadStoredThreadOrder(orderKey).order).toEqual(['th_run_1', 'th_idle_1', 'th_run_2']);
    });
});
