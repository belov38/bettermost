// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DragDropContext, Draggable, Droppable} from '@hello-pangea/dnd';
import type {DraggableProvided, DraggableStateSnapshot, DropResult} from '@hello-pangea/dnd';
import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {matchPath, useLocation} from 'react-router-dom';

import {
    AlertCircleOutlineIcon,
    ArchiveArrowUpOutlineIcon,
    ArchiveOutlineIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ClockOutlineIcon,
    PlusIcon,
} from '@mattermost/compass-icons/components';
import {WithTooltip} from '@mattermost/shared/components/tooltip';
import type {AgentThread, AgentThreadStatus} from '@mattermost/types/agent_harness';

import {getCurrentTeam} from 'mattermost-redux/selectors/entities/teams';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    archiveHarnessThread,
    fetchHarnessProviders,
    fetchHarnessThreads,
    getNewAgentThreadRoute,
    openAgentThread,
    unarchiveHarnessThread,
} from 'actions/agent_harness';
import {openModal} from 'actions/views/modals';
import {getSelectedPostId} from 'selectors/rhs';
import {
    getActiveAgentThreadStatuses,
    getActivePrivateAgentThreads,
    getAgentArchivedThreadsError,
    getAgentThreadById,
    getArchivedPrivateAgentThreads,
    isAgentActiveThreadsLoaded,
    isAgentArchivedThreadsLoaded,
    isAgentArchivedThreadsLoading,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import NewAgentThreadModal from 'components/agent_harness/new_thread_modal/new_agent_thread_modal';
import AgentProviderIcon from 'components/agent_harness/provider_icon';

import {getHistory} from 'utils/browser_history';
import {ModalIdentifiers} from 'utils/constants';

import type {GlobalState} from 'types/store';

import {
    applyManualThreadOrder,
    buildThreadOrderStorageKey,
    computeVisibleActiveThreads,
    DEFAULT_VISIBLE_ACTIVE_THREADS,
    isBusyAgentThreadStatus,
    loadStoredThreadOrder,
    prependThreadIdToOrder,
    reconcileManualOrderAfterFullLoad,
    removeThreadIdFromOrder,
    reorderVisibleSliceInFullOrder,
    saveStoredThreadOrder,
} from './sidebar_thread_order';

import './agent_threads_sidebar_section.scss';

const DragGripIcon: React.FC = () => (
    <svg
        width='10'
        height='14'
        viewBox='0 0 10 14'
        fill='currentColor'
        aria-hidden='true'
    >
        <circle
            cx='3'
            cy='3'
            r='1.2'
        />
        <circle
            cx='7'
            cy='3'
            r='1.2'
        />
        <circle
            cx='3'
            cy='7'
            r='1.2'
        />
        <circle
            cx='7'
            cy='7'
            r='1.2'
        />
        <circle
            cx='3'
            cy='11'
            r='1.2'
        />
        <circle
            cx='7'
            cy='11'
            r='1.2'
        />
    </svg>
);

const ThreadStatusIndicator: React.FC<{threadId: string; status: AgentThreadStatus; driverKind?: string}> = ({
    threadId,
    status,
    driverKind,
}) => {
    const {formatMessage} = useIntl();

    if (status === 'running') {
        return (
            <span
                className='AgentSidebarSection__status AgentSidebarSection__status--running'
                role='status'
                aria-label={formatMessage({id: 'agent_harness.sidebar.status.running', defaultMessage: 'Running'})}
                data-testid={`agent-sidebar-status-running-${threadId}`}
            >
                <span
                    className='AgentSidebarSection__spinner'
                    aria-hidden='true'
                />
            </span>
        );
    }

    if (status === 'waiting_approval' || status === 'waiting_input') {
        const waitingLabel = status === 'waiting_input' ?
            formatMessage({id: 'agent_harness.sidebar.status.waiting_input', defaultMessage: 'Waiting for input'}) :
            formatMessage({id: 'agent_harness.sidebar.status.waiting', defaultMessage: 'Waiting for approval'});
        return (
            <span
                className='AgentSidebarSection__status AgentSidebarSection__status--waiting'
                role='status'
                aria-label={waitingLabel}
                data-testid={`agent-sidebar-status-waiting-${threadId}`}
            >
                <span
                    className='AgentSidebarSection__approvalBadge'
                    aria-hidden='true'
                >
                    <ClockOutlineIcon size={11}/>
                </span>
            </span>
        );
    }

    if (status === 'error') {
        return (
            <span
                className='AgentSidebarSection__status AgentSidebarSection__status--error'
                role='status'
                aria-label={formatMessage({id: 'agent_harness.sidebar.status.error', defaultMessage: 'Error'})}
                data-testid={`agent-sidebar-status-error-${threadId}`}
            >
                <AlertCircleOutlineIcon size={14}/>
            </span>
        );
    }

    return (
        <span
            className='AgentSidebarSection__status AgentSidebarSection__status--idle'
            aria-label={formatMessage({id: 'agent_harness.sidebar.status.idle', defaultMessage: 'Idle'})}
            data-testid={`agent-sidebar-status-idle-${threadId}`}
        >
            {driverKind ? (
                <AgentProviderIcon
                    driverKind={driverKind}
                    size={13}
                />
            ) : (
                <span
                    className='AgentSidebarSection__idleDot'
                    aria-hidden='true'
                />
            )}
        </span>
    );
};

type ThreadRowProps = {
    thread: AgentThread;
    status: AgentThreadStatus;
    isSelected: boolean;
    busy: boolean;
    draggableProvided?: DraggableProvided;
    draggableSnapshot?: DraggableStateSnapshot;
    onOpen: (thread: AgentThread) => void;
    onArchiveRequest: (thread: AgentThread, status: AgentThreadStatus) => void;
    onUnarchive: (threadId: string) => void;
};

const AgentSidebarThreadRow: React.FC<ThreadRowProps> = ({
    thread,
    status,
    isSelected,
    busy,
    draggableProvided,
    draggableSnapshot,
    onOpen,
    onArchiveRequest,
    onUnarchive,
}) => {
    const {formatMessage} = useIntl();
    const isArchived = thread.archived_at > 0;
    const displayTitle = thread.title || formatMessage({
        id: 'agent_harness.sidebar.untitled_thread',
        defaultMessage: 'Untitled agent thread',
    });

    const handleArchiveToggle = (e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (isArchived) {
            onUnarchive(thread.id);
        } else {
            onArchiveRequest(thread, status);
        }
    };

    const archiveActionLabel = isArchived ?
        formatMessage({id: 'agent_harness.sidebar.unarchive', defaultMessage: 'Unarchive thread'}) :
        formatMessage({id: 'agent_harness.sidebar.archive', defaultMessage: 'Archive thread'});

    const reorderLabel = formatMessage(
        {id: 'agent_harness.sidebar.reorder', defaultMessage: 'Reorder {title}'},
        {title: displayTitle},
    );

    const isDragging = Boolean(draggableSnapshot?.isDragging);

    return (
        <li
            ref={draggableProvided?.innerRef}
            {...(draggableProvided?.draggableProps ?? {})}
            className={classNames('SidebarChannel AgentSidebarSection__item', {
                active: isSelected,
                'AgentSidebarSection__item--archived': isArchived,
                'AgentSidebarSection__item--dragging': isDragging,
                'AgentSidebarSection__item--draggable': Boolean(draggableProvided),
            })}
            data-testid={`agent-sidebar-thread-${thread.id}`}
        >
            {draggableProvided && !isArchived && (
                <span
                    {...draggableProvided.dragHandleProps}
                    className='AgentSidebarSection__dragHandle'
                    aria-label={reorderLabel}
                    title={reorderLabel}
                    data-testid={`agent-sidebar-drag-handle-${thread.id}`}
                >
                    <DragGripIcon/>
                </span>
            )}
            <button
                type='button'
                className='SidebarLink AgentSidebarSection__link'
                onClick={() => onOpen(thread)}
                title={displayTitle}
                data-testid={`agent-sidebar-thread-btn-${thread.id}`}
            >
                <ThreadStatusIndicator
                    threadId={thread.id}
                    status={status}
                    driverKind={thread.driver_kind}
                />
                <span className='SidebarChannelLinkLabel_wrapper AgentSidebarSection__labelWrap'>
                    <span className='SidebarChannelLinkLabel AgentSidebarSection__label'>
                        {displayTitle}
                    </span>
                </span>
            </button>
            <WithTooltip
                title={
                    isArchived ? (
                        <FormattedMessage
                            id='agent_harness.sidebar.unarchive'
                            defaultMessage='Unarchive thread'
                        />
                    ) : (
                        <FormattedMessage
                            id='agent_harness.sidebar.archive'
                            defaultMessage='Archive thread'
                        />
                    )
                }
            >
                <button
                    type='button'
                    className='AgentSidebarSection__actionBtn'
                    disabled={busy}
                    onClick={handleArchiveToggle}
                    aria-label={archiveActionLabel}
                    data-testid={`agent-sidebar-${isArchived ? 'unarchive' : 'archive'}-${thread.id}`}
                >
                    {isArchived ? <ArchiveArrowUpOutlineIcon size={14}/> : <ArchiveOutlineIcon size={14}/>}
                </button>
            </WithTooltip>
        </li>
    );
};

const AgentThreadsSidebarSection: React.FC = () => {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const location = useLocation();

    const enabled = useSelector(isAgentHarnessEnabled);
    const currentUserId = useSelector(getCurrentUserId);
    const activeThreads = useSelector(getActivePrivateAgentThreads);
    const archivedThreads = useSelector(getArchivedPrivateAgentThreads);
    const activeLoaded = useSelector(isAgentActiveThreadsLoaded);
    const archivedLoaded = useSelector(isAgentArchivedThreadsLoaded);
    const archivedLoading = useSelector(isAgentArchivedThreadsLoading);
    const archivedError = useSelector(getAgentArchivedThreadsError);
    const currentTeam = useSelector(getCurrentTeam);
    const selectedPostId = useSelector(getSelectedPostId);

    const activeRouteThreadId = useMemo(() => {
        const match = matchPath<{threadId?: string}>(location.pathname, {
            path: '/:team/agents/:threadId',
            exact: false,
        });
        if (!match?.params?.threadId || match.params.threadId === 'new') {
            return '';
        }
        return match.params.threadId;
    }, [location.pathname]);

    const isOnNewAgentRoute = useMemo(() => {
        return Boolean(matchPath(location.pathname, {
            path: '/:team/agents/new',
            exact: true,
        }));
    }, [location.pathname]);

    const routeThread = useSelector((state: GlobalState) => (
        activeRouteThreadId ? getAgentThreadById(state, activeRouteThreadId) : undefined
    ));

    // Resolve currently selected thread ID: /:team/agents/:id takes precedence, with RHS root-post fallback on channel routes.
    const selectedThreadId = useMemo(() => {
        if (isOnNewAgentRoute) {
            return '';
        }
        if (activeRouteThreadId) {
            return activeRouteThreadId;
        }
        if (selectedPostId) {
            const matchedActive = activeThreads.find((t) => t.root_post_id === selectedPostId);
            if (matchedActive) {
                return matchedActive.id;
            }
            const matchedArchived = archivedThreads.find((t) => t.root_post_id === selectedPostId);
            if (matchedArchived) {
                return matchedArchived.id;
            }
        }
        return '';
    }, [isOnNewAgentRoute, activeRouteThreadId, selectedPostId, activeThreads, archivedThreads]);

    // Compute live status map for all active threads via memoized selector so visibility & rows stay in sync.
    const activeStatusById = useSelector(getActiveAgentThreadStatuses);

    const storageKey = useMemo(() => {
        const basePath = typeof window === 'undefined' ? '' : (window as Window & {basename?: string}).basename;
        return buildThreadOrderStorageKey(currentUserId, basePath);
    }, [currentUserId]);

    const [collapsed, setCollapsed] = useState(false);
    const [showAllActive, setShowAllActive] = useState(false);
    const [archivedExpanded, setArchivedExpanded] = useState(false);
    const [busyThreads, setBusyThreads] = useState<Record<string, boolean>>({});
    const [confirmArchiveThread, setConfirmArchiveThread] = useState<AgentThread | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [manualOrder, setManualOrder] = useState<string[]>(() => loadStoredThreadOrder(storageKey).order);

    const storageVersionRef = useRef(0);
    const dragSnapshotRef = useRef<{
        visibleIds: string[];
        storageVersion: number;
    } | null>(null);
    const [frozenDragVisibleIds, setFrozenDragVisibleIds] = useState<string[] | null>(null);
    const lastAutoExpandedArchivedIdRef = useRef<string>('');

    // Reload stored manual order whenever the active account / storageKey changes.
    useEffect(() => {
        storageVersionRef.current += 1;
        setManualOrder(loadStoredThreadOrder(storageKey).order);
    }, [storageKey]);

    // Sync manual thread order across same-browser tabs via window 'storage' events.
    useEffect(() => {
        if (!storageKey || typeof window === 'undefined') {
            return undefined;
        }
        const onStorage = (e: StorageEvent) => {
            if (e.key !== storageKey) {
                return;
            }
            storageVersionRef.current += 1;
            setManualOrder(loadStoredThreadOrder(storageKey).order);
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
    }, [storageKey]);

    useEffect(() => {
        if (!enabled) {
            return;
        }
        dispatch(fetchHarnessThreads(false));
        dispatch(fetchHarnessProviders());
    }, [dispatch, enabled]);

    // Prune stale/archived IDs from manualOrder ONLY after a complete active-list reconciliation.
    useEffect(() => {
        if (!activeLoaded) {
            return;
        }
        const activeIds = new Set(activeThreads.map((t) => t.id));
        setManualOrder((prev) => {
            const next = reconcileManualOrderAfterFullLoad(prev, activeIds);
            if (next !== prev) {
                saveStoredThreadOrder(storageKey, next);
            }
            return next;
        });
    }, [activeLoaded, activeThreads, storageKey]);

    // When navigating directly to an archived thread URL, open Archived disclosure on entry
    // and ensure archived threads are fetched.
    const selectedArchivedThread = useMemo(() => {
        if (routeThread && routeThread.archived_at > 0 && !routeThread.delete_at) {
            return routeThread;
        }
        if (selectedThreadId) {
            return archivedThreads.find((t) => t.id === selectedThreadId);
        }
        return undefined;
    }, [routeThread, selectedThreadId, archivedThreads]);

    useEffect(() => {
        if (!enabled || !selectedArchivedThread) {
            lastAutoExpandedArchivedIdRef.current = '';
            return;
        }
        if (lastAutoExpandedArchivedIdRef.current !== selectedArchivedThread.id) {
            lastAutoExpandedArchivedIdRef.current = selectedArchivedThread.id;
            setArchivedExpanded(true);
            if (!archivedLoaded && !archivedLoading) {
                dispatch(fetchHarnessThreads(true));
            }
        }
    }, [enabled, selectedArchivedThread, archivedLoaded, archivedLoading, dispatch]);

    const persistManualOrder = useCallback((nextOrder: string[]) => {
        storageVersionRef.current += 1;
        setManualOrder(nextOrder);
        const saved = saveStoredThreadOrder(storageKey, nextOrder);
        if (!saved) {
            setActionError(formatMessage({
                id: 'agent_harness.sidebar.order_save_error',
                defaultMessage: 'Thread order updated for this session, but could not be saved to browser storage.',
            }));
        }
    }, [storageKey, formatMessage]);

    const orderedActiveThreads = useMemo(
        () => applyManualThreadOrder(activeThreads, manualOrder),
        [activeThreads, manualOrder],
    );

    const activeProjection = useMemo(
        () => computeVisibleActiveThreads(orderedActiveThreads, {
            expanded: showAllActive,
            sectionCollapsed: collapsed,
            selectedThreadId,
            statusById: activeStatusById,
            limit: DEFAULT_VISIBLE_ACTIVE_THREADS,
        }),
        [orderedActiveThreads, showAllActive, collapsed, selectedThreadId, activeStatusById],
    );

    const visibleActiveThreads = useMemo(() => {
        if (frozenDragVisibleIds) {
            const byId = new Map(orderedActiveThreads.map((t) => [t.id, t]));
            return frozenDragVisibleIds.map((id) => byId.get(id)).filter((t): t is AgentThread => Boolean(t));
        }
        return activeProjection.visible;
    }, [frozenDragVisibleIds, activeProjection.visible, orderedActiveThreads]);

    const handleDragStart = useCallback(() => {
        const visibleIds = activeProjection.visible.map((t) => t.id);
        dragSnapshotRef.current = {
            visibleIds,
            storageVersion: storageVersionRef.current,
        };
        setFrozenDragVisibleIds(visibleIds);
    }, [activeProjection.visible]);

    const handleDragEnd = useCallback((result: DropResult) => {
        const snapshot = dragSnapshotRef.current;
        dragSnapshotRef.current = null;
        setFrozenDragVisibleIds(null);

        if (!snapshot || !result.destination) {
            return;
        }
        if (result.source.droppableId !== result.destination.droppableId) {
            return;
        }
        if (result.source.index === result.destination.index) {
            return;
        }

        // Cancel without saving if another tab changed the order mid-drag.
        if (snapshot.storageVersion !== storageVersionRef.current) {
            return;
        }

        const fullOrderIds = orderedActiveThreads.map((t) => t.id);
        const nextFullOrder = reorderVisibleSliceInFullOrder(
            fullOrderIds,
            snapshot.visibleIds,
            result.source.index,
            result.destination.index,
        );
        if (!nextFullOrder) {
            return;
        }
        setActionError(null);
        persistManualOrder(nextFullOrder);
    }, [orderedActiveThreads, persistManualOrder]);

    const handleToggleArchivedDisclosure = useCallback(() => {
        setArchivedExpanded((prev) => {
            const next = !prev;
            if (next && !archivedLoaded && !archivedLoading) {
                dispatch(fetchHarnessThreads(true));
            }
            return next;
        });
    }, [dispatch, archivedLoaded, archivedLoading]);

    const handleRetryArchived = useCallback(() => {
        dispatch(fetchHarnessThreads(true));
    }, [dispatch]);

    const handleNewThread = useCallback(() => {
        if (currentTeam?.name) {
            getHistory().push(getNewAgentThreadRoute(currentTeam.name));
            return;
        }
        dispatch(openModal({
            modalId: ModalIdentifiers.AGENT_NEW_THREAD,
            dialogType: NewAgentThreadModal,
            dialogProps: {},
        }));
    }, [dispatch, currentTeam?.name]);

    const handleOpenThread = useCallback((thread: AgentThread) => {
        dispatch(openAgentThread(thread));
    }, [dispatch]);

    const performArchiveThread = useCallback(async (threadId: string) => {
        setConfirmArchiveThread(null);
        setActionError(null);
        setBusyThreads((prev) => ({...prev, [threadId]: true}));
        const res = await dispatch(archiveHarnessThread(threadId));
        setBusyThreads((prev) => ({...prev, [threadId]: false}));
        if (res.error) {
            setActionError(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.sidebar.archive_error',
                    defaultMessage: 'Failed to archive agent thread.',
                }),
            );
            return;
        }
        setManualOrder((prev) => {
            const next = removeThreadIdFromOrder(prev, threadId);
            if (next !== prev) {
                saveStoredThreadOrder(storageKey, next);
            }
            return next;
        });

        // Follow the selected thread into Archived so selection remains visible.
        if (threadId === selectedThreadId) {
            setArchivedExpanded(true);
            if (!archivedLoaded && !archivedLoading) {
                dispatch(fetchHarnessThreads(true));
            }
        }
    }, [dispatch, formatMessage, storageKey, selectedThreadId, archivedLoaded, archivedLoading]);

    const handleArchiveRequest = useCallback((thread: AgentThread, status: AgentThreadStatus) => {
        if (isBusyAgentThreadStatus(status)) {
            setConfirmArchiveThread(thread);
            return;
        }
        performArchiveThread(thread.id);
    }, [performArchiveThread]);

    const handleUnarchiveThread = useCallback(async (threadId: string) => {
        setActionError(null);
        setBusyThreads((prev) => ({...prev, [threadId]: true}));
        const res = await dispatch(unarchiveHarnessThread(threadId));
        setBusyThreads((prev) => ({...prev, [threadId]: false}));
        if (res.error) {
            setActionError(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.sidebar.unarchive_error',
                    defaultMessage: 'Failed to restore agent thread.',
                }),
            );
            return;
        }

        // Restored threads appear at the top of the active list while preserving URL and selection.
        persistManualOrder(prependThreadIdToOrder(orderedActiveThreads.map((t) => t.id), threadId));
    }, [dispatch, formatMessage, persistManualOrder, orderedActiveThreads]);

    // Merge selected archived thread (from route detail) into displayed archived rows even before archive list finishes loading.
    const displayedArchivedThreads = useMemo(() => {
        if (!archivedExpanded) {
            return selectedArchivedThread ? [selectedArchivedThread] : [];
        }
        if (selectedArchivedThread && !archivedThreads.some((t) => t.id === selectedArchivedThread.id)) {
            return [selectedArchivedThread, ...archivedThreads];
        }
        return archivedThreads;
    }, [archivedExpanded, archivedThreads, selectedArchivedThread]);

    if (!enabled) {
        return null;
    }

    const archivedDisclosureLabel = archivedLoaded ?
        formatMessage(
            {id: 'agent_harness.sidebar.archived_with_count', defaultMessage: 'Archived ({count})'},
            {count: archivedThreads.length},
        ) :
        formatMessage({id: 'agent_harness.sidebar.archived', defaultMessage: 'Archived'});

    return (
        <div
            className={classNames('SidebarChannelGroup a11y__section AgentSidebarSection', {
                isCollapsed: collapsed,
            })}
            data-testid='agent-threads-sidebar-section'
        >
            <div className='SidebarChannelGroupHeader AgentSidebarSection__header'>
                <button
                    type='button'
                    className='SidebarChannelGroupHeader_groupButton'
                    aria-expanded={!collapsed}
                    onClick={() => setCollapsed((v) => !v)}
                    data-testid='agent-sidebar-collapse-toggle'
                >
                    <i
                        className={classNames('icon icon-chevron-down', {
                            'icon-rotate-minus-90': collapsed,
                        })}
                    />
                    <div className='SidebarChannelGroupHeader_text'>
                        <FormattedMessage
                            id='agent_harness.sidebar.header'
                            defaultMessage='AGENTS'
                        />
                    </div>
                </button>
                <div className='AgentSidebarSection__headerActions'>
                    <WithTooltip
                        title={
                            <FormattedMessage
                                id='agent_harness.sidebar.new_thread'
                                defaultMessage='New Agent Thread'
                            />
                        }
                    >
                        <button
                            type='button'
                            className={classNames('SidebarChannelGroupHeader_addButton AgentSidebarSection__headerBtn', {
                                'AgentSidebarSection__headerBtn--active': isOnNewAgentRoute,
                            })}
                            aria-label={formatMessage({
                                id: 'agent_harness.sidebar.new_thread',
                                defaultMessage: 'New Agent Thread',
                            })}
                            onClick={handleNewThread}
                            data-testid='agent-sidebar-new-thread-btn'
                        >
                            <PlusIcon size={16}/>
                        </button>
                    </WithTooltip>
                </div>
            </div>

            <div className='SidebarChannelGroup_content'>
                {!collapsed && actionError && (
                    <div
                        className='AgentSidebarSection__error'
                        role='alert'
                        data-testid='agent-sidebar-action-error'
                    >
                        {actionError}
                    </div>
                )}

                {confirmArchiveThread && (
                    <div
                        className='AgentSidebarSection__confirm'
                        role='alertdialog'
                        data-testid='agent-sidebar-archive-confirm'
                    >
                        <div className='AgentSidebarSection__confirmText'>
                            <FormattedMessage
                                id='agent_harness.sidebar.archive_running_warning'
                                defaultMessage='Archiving will stop the active run.'
                            />
                        </div>
                        <div className='AgentSidebarSection__confirmActions'>
                            <button
                                type='button'
                                className='AgentSidebarSection__confirmBtn'
                                onClick={() => setConfirmArchiveThread(null)}
                            >
                                <FormattedMessage
                                    id='agent_harness.composer.cancel'
                                    defaultMessage='Cancel'
                                />
                            </button>
                            <button
                                type='button'
                                className='AgentSidebarSection__confirmBtn AgentSidebarSection__confirmBtn--danger'
                                onClick={() => performArchiveThread(confirmArchiveThread.id)}
                                data-testid='agent-sidebar-archive-confirm-btn'
                            >
                                <FormattedMessage
                                    id='agent_harness.center_view.archive_and_stop'
                                    defaultMessage='Archive & stop'
                                />
                            </button>
                        </div>
                    </div>
                )}

                {visibleActiveThreads.length === 0 ? (
                    !collapsed && (
                        <div
                            className='AgentSidebarSection__empty'
                            data-testid='agent-sidebar-empty'
                        >
                            <FormattedMessage
                                id='agent_harness.sidebar.no_threads'
                                defaultMessage='No agent threads yet'
                            />
                        </div>
                    )
                ) : (
                    <DragDropContext
                        onDragStart={handleDragStart}
                        onDragEnd={handleDragEnd}
                    >
                        <Droppable droppableId='agent-active-threads'>
                            {(droppableProvided) => (
                                <ul
                                    id='agent-active-threads-list'
                                    ref={droppableProvided.innerRef}
                                    {...droppableProvided.droppableProps}
                                    className='NavGroupContent AgentSidebarSection__list'
                                    data-testid='agent-sidebar-active-list'
                                >
                                    {visibleActiveThreads.map((thread, index) => {
                                        const isSelected = Boolean(selectedThreadId && selectedThreadId === thread.id);
                                        const status = activeStatusById[thread.id] ?? 'idle';
                                        return (
                                            <Draggable
                                                key={thread.id}
                                                draggableId={`agent-thread-${thread.id}`}
                                                index={index}
                                            >
                                                {(draggableProvided, draggableSnapshot) => (
                                                    <AgentSidebarThreadRow
                                                        thread={thread}
                                                        status={status}
                                                        isSelected={isSelected}
                                                        busy={Boolean(busyThreads[thread.id])}
                                                        draggableProvided={draggableProvided}
                                                        draggableSnapshot={draggableSnapshot}
                                                        onOpen={handleOpenThread}
                                                        onArchiveRequest={handleArchiveRequest}
                                                        onUnarchive={handleUnarchiveThread}
                                                    />
                                                )}
                                            </Draggable>
                                        );
                                    })}
                                    {droppableProvided.placeholder}
                                </ul>
                            )}
                        </Droppable>
                    </DragDropContext>
                )}

                {!collapsed && activeProjection.hasOverflow && (
                    <button
                        type='button'
                        className='AgentSidebarSection__disclosureBtn'
                        aria-expanded={showAllActive}
                        aria-controls='agent-active-threads-list'
                        onClick={() => setShowAllActive((prev) => !prev)}
                        data-testid='agent-sidebar-show-more-btn'
                    >
                        {showAllActive ? (
                            <FormattedMessage
                                id='agent_harness.sidebar.show_less'
                                defaultMessage='Show less'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.sidebar.show_more'
                                defaultMessage='Show {count} more'
                                values={{count: activeProjection.hiddenCount}}
                            />
                        )}
                    </button>
                )}

                {!collapsed && (
                    <div
                        className='AgentSidebarSection__archivedSection'
                        data-testid='agent-sidebar-archived-section'
                    >
                        <button
                            type='button'
                            className='AgentSidebarSection__disclosureBtn AgentSidebarSection__archivedToggle'
                            aria-expanded={archivedExpanded}
                            aria-controls='agent-archived-threads-list'
                            onClick={handleToggleArchivedDisclosure}
                            data-testid='agent-sidebar-archived-toggle'
                        >
                            <span
                                className='AgentSidebarSection__disclosureChevron'
                                aria-hidden='true'
                            >
                                {archivedExpanded ? <ChevronDownIcon size={13}/> : <ChevronRightIcon size={13}/>}
                            </span>
                            <span>{archivedDisclosureLabel}</span>
                        </button>

                        {archivedExpanded && archivedLoading && displayedArchivedThreads.length === 0 && (
                            <div
                                className='AgentSidebarSection__archivedStatus'
                                data-testid='agent-sidebar-archived-loading'
                            >
                                <FormattedMessage
                                    id='agent_harness.sidebar.loading_archived'
                                    defaultMessage='Loading archived threads…'
                                />
                            </div>
                        )}

                        {archivedExpanded && archivedError && displayedArchivedThreads.length === 0 && !archivedLoading && (
                            <div
                                className='AgentSidebarSection__archivedStatus AgentSidebarSection__archivedStatus--error'
                                role='alert'
                                data-testid='agent-sidebar-archived-error'
                            >
                                <span>
                                    <FormattedMessage
                                        id='agent_harness.sidebar.archived_load_error'
                                        defaultMessage='Couldn’t load archived threads'
                                    />
                                </span>
                                <button
                                    type='button'
                                    className='AgentSidebarSection__retryBtn'
                                    onClick={handleRetryArchived}
                                    data-testid='agent-sidebar-archived-retry'
                                >
                                    <FormattedMessage
                                        id='agent_harness.center_view.retry'
                                        defaultMessage='Retry'
                                    />
                                </button>
                            </div>
                        )}

                        {archivedExpanded && archivedLoaded && !archivedLoading && !archivedError && displayedArchivedThreads.length === 0 && (
                            <div
                                className='AgentSidebarSection__archivedStatus'
                                data-testid='agent-sidebar-archived-empty'
                            >
                                <FormattedMessage
                                    id='agent_harness.sidebar.no_archived'
                                    defaultMessage='No archived threads'
                                />
                            </div>
                        )}

                        {displayedArchivedThreads.length > 0 && (
                            <ul
                                id='agent-archived-threads-list'
                                className='NavGroupContent AgentSidebarSection__list AgentSidebarSection__archivedList'
                                data-testid='agent-sidebar-archived-list'
                            >
                                {displayedArchivedThreads.map((thread) => {
                                    const isSelected = Boolean(selectedThreadId && selectedThreadId === thread.id);
                                    return (
                                        <AgentSidebarThreadRow
                                            key={thread.id}
                                            thread={thread}
                                            status='idle'
                                            isSelected={isSelected}
                                            busy={Boolean(busyThreads[thread.id])}
                                            onOpen={handleOpenThread}
                                            onArchiveRequest={handleArchiveRequest}
                                            onUnarchive={handleUnarchiveThread}
                                        />
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                )}

                {collapsed && selectedArchivedThread && (
                    <ul
                        className='NavGroupContent AgentSidebarSection__list AgentSidebarSection__archivedList'
                        data-testid='agent-sidebar-collapsed-selected-archived'
                    >
                        <AgentSidebarThreadRow
                            thread={selectedArchivedThread}
                            status='idle'
                            isSelected={true}
                            busy={Boolean(busyThreads[selectedArchivedThread.id])}
                            onOpen={handleOpenThread}
                            onArchiveRequest={handleArchiveRequest}
                            onUnarchive={handleUnarchiveThread}
                        />
                    </ul>
                )}
            </div>
        </div>
    );
};

export default AgentThreadsSidebarSection;
