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
    SettingsOutlineIcon,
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
    markAgentThreadRead,
    markAgentThreadUnread,
    openAgentThread,
    unarchiveHarnessThread,
    updateHarnessThread,
} from 'actions/agent_harness';
import {openModal} from 'actions/views/modals';
import {getSelectedPostId} from 'selectors/rhs';
import {
    getActiveAgentThreadStatuses,
    getActivePrivateAgentThreads,
    getAgentArchivedThreadsError,
    getAgentLastRunOutcomeByThreadId,
    getAgentThreadById,
    getArchivedPrivateAgentThreads,
    getUnreadAgentThreadIds,
    isAgentActiveThreadsLoaded,
    isAgentArchivedThreadsLoaded,
    isAgentArchivedThreadsLoading,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import AgentEnvironmentModal from 'components/agent_harness/environment_modal/agent_environment_modal';
import NewAgentThreadModal from 'components/agent_harness/new_thread_modal/new_agent_thread_modal';
import AgentProviderIcon from 'components/agent_harness/provider_icon';

import {getHistory} from 'utils/browser_history';
import {ModalIdentifiers} from 'utils/constants';

import type {GlobalState} from 'types/store';

import {
    applyManualThreadOrder,
    buildThreadOrderStorageKey,
    buildUnreadThreadsStorageKey,
    computeVisibleActiveThreads,
    DEFAULT_VISIBLE_ACTIVE_THREADS,
    isBusyAgentThreadStatus,
    loadStoredThreadOrder,
    loadStoredUnreadThreadIds,
    prependThreadIdToOrder,
    reconcileManualOrderAfterFullLoad,
    removeThreadIdFromOrder,
    reorderVisibleSliceInFullOrder,
    saveStoredThreadOrder,
    saveStoredUnreadThreadIds,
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

const MAX_THREAD_TITLE_RUNES = 256;

type ThreadRowProps = {
    thread: AgentThread;
    status: AgentThreadStatus;
    isSelected: boolean;
    isOpenInCenter: boolean;
    isUnread?: boolean;
    isEditing?: boolean;
    sidebarEditSessionRef: React.MutableRefObject<number>;
    busy: boolean;
    draggableProvided?: DraggableProvided;
    draggableSnapshot?: DraggableStateSnapshot;
    onOpen: (thread: AgentThread) => void;
    onStartRename: (threadId: string) => void;
    onEndRename: (threadId: string) => void;
    onRename: (threadId: string, nextTitle: string) => Promise<string | null>;
    onArchiveRequest: (thread: AgentThread, status: AgentThreadStatus) => void;
    onUnarchive: (threadId: string) => void;
};

const AgentSidebarThreadRow: React.FC<ThreadRowProps> = ({
    thread,
    status,
    isSelected,
    isOpenInCenter,
    isUnread = false,
    isEditing = false,
    sidebarEditSessionRef,
    busy,
    draggableProvided,
    draggableSnapshot,
    onOpen,
    onStartRename,
    onEndRename,
    onRename,
    onArchiveRequest,
    onUnarchive,
}) => {
    const {formatMessage} = useIntl();
    const rowBtnRef = useRef<HTMLButtonElement | null>(null);
    const renameInputRef = useRef<HTMLInputElement | null>(null);
    const cancelRenameRef = useRef(false);
    const savingRenameRef = useRef(false);
    const threadTitleRef = useRef(thread.title);
    threadTitleRef.current = thread.title;
    const [draftTitle, setDraftTitle] = useState('');
    const [savingRename, setSavingRename] = useState(false);
    const [renameError, setRenameError] = useState<string | null>(null);

    const isArchived = thread.archived_at > 0;
    const showUnread = isUnread && !isSelected && !isArchived;
    const untitledFallback = formatMessage({
        id: 'agent_harness.sidebar.untitled_thread',
        defaultMessage: 'Untitled agent thread',
    });
    const displayTitle = thread.title || untitledFallback;

    useEffect(() => {
        if (!isEditing) {
            setRenameError(null);
            cancelRenameRef.current = false;
            savingRenameRef.current = false;
            setSavingRename(false);
            return undefined;
        }
        cancelRenameRef.current = false;
        savingRenameRef.current = false;
        setSavingRename(false);
        setRenameError(null);
        setDraftTitle(threadTitleRef.current || '');
        const timer = window.setTimeout(() => {
            const input = renameInputRef.current;
            if (input) {
                input.focus();
                input.select();
            }
        }, 0);
        return () => window.clearTimeout(timer);
    }, [isEditing]);

    const restoreRowFocus = (sessionId: number) => {
        window.setTimeout(() => {
            if (sidebarEditSessionRef.current === sessionId) {
                rowBtnRef.current?.focus();
            }
        }, 0);
    };

    const commitRename = async (source: 'enter' | 'blur') => {
        if (savingRenameRef.current) {
            return;
        }
        const sessionId = sidebarEditSessionRef.current;
        const nextTitle = draftTitle.trim();
        if (!nextTitle || nextTitle === (thread.title || '')) {
            setRenameError(null);
            onEndRename(thread.id);
            if (source === 'enter') {
                restoreRowFocus(sessionId);
            }
            return;
        }
        if (Array.from(nextTitle).length > MAX_THREAD_TITLE_RUNES) {
            setRenameError(formatMessage({
                id: 'agent_harness.rename.too_long',
                defaultMessage: 'Thread title must be 256 characters or fewer.',
            }));
            return;
        }
        savingRenameRef.current = true;
        setSavingRename(true);
        setRenameError(null);
        const err = await onRename(thread.id, nextTitle);
        if (sidebarEditSessionRef.current !== sessionId) {
            return;
        }
        savingRenameRef.current = false;
        setSavingRename(false);
        if (err) {
            setRenameError(err);
            return;
        }
        setRenameError(null);
        onEndRename(thread.id);
        if (source === 'enter') {
            restoreRowFocus(sessionId);
        }
    };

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
                unread: showUnread,
                'AgentSidebarSection__item--unread': showUnread,
                'AgentSidebarSection__item--archived': isArchived,
                'AgentSidebarSection__item--editing': isEditing,
                'AgentSidebarSection__item--dragging': isDragging,
                'AgentSidebarSection__item--draggable': Boolean(draggableProvided),
            })}
            data-testid={`agent-sidebar-thread-${thread.id}`}
        >
            {draggableProvided && !isArchived && !isEditing && (
                <div
                    {...draggableProvided.dragHandleProps}
                    className='AgentSidebarSection__dragHandle'
                    aria-label={reorderLabel}
                    title={reorderLabel}
                    data-testid={`agent-sidebar-drag-handle-${thread.id}`}
                >
                    <DragGripIcon/>
                </div>
            )}
            {isEditing ? (
                <div className='AgentSidebarSection__editShell'>
                    <div className='SidebarLink AgentSidebarSection__link AgentSidebarSection__link--editing'>
                        <ThreadStatusIndicator
                            threadId={thread.id}
                            status={status}
                            driverKind={thread.driver_kind}
                        />
                        <input
                            ref={renameInputRef}
                            type='text'
                            className={classNames('AgentSidebarSection__renameInput', {
                                'AgentSidebarSection__renameInput--error': Boolean(renameError),
                            })}
                            value={draftTitle}
                            readOnly={savingRename}
                            placeholder={untitledFallback}
                            aria-label={formatMessage({
                                id: 'agent_harness.center_view.rename_input',
                                defaultMessage: 'Thread title',
                            })}
                            aria-invalid={Boolean(renameError)}
                            onChange={(e) => {
                                if (savingRenameRef.current) {
                                    return;
                                }
                                setDraftTitle(e.target.value);
                                if (renameError) {
                                    setRenameError(null);
                                }
                            }}
                            onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) {
                                    return;
                                }
                                if (e.key === 'Escape') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const cancelSessionId = sidebarEditSessionRef.current + 1;
                                    sidebarEditSessionRef.current = cancelSessionId;
                                    cancelRenameRef.current = true;
                                    savingRenameRef.current = false;
                                    setSavingRename(false);
                                    setRenameError(null);
                                    onEndRename(thread.id);
                                    restoreRowFocus(cancelSessionId);
                                } else if (e.key === 'Enter') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    commitRename('enter');
                                }
                            }}
                            onBlur={() => {
                                if (cancelRenameRef.current || savingRenameRef.current) {
                                    cancelRenameRef.current = false;
                                    return;
                                }
                                commitRename('blur');
                            }}
                            data-testid={`agent-sidebar-rename-input-${thread.id}`}
                        />
                    </div>
                    {renameError && (
                        <div
                            className='AgentSidebarSection__renameError'
                            role='alert'
                            data-testid={`agent-sidebar-rename-error-${thread.id}`}
                        >
                            {renameError}
                        </div>
                    )}
                </div>
            ) : (
                <>
                    <button
                        ref={rowBtnRef}
                        type='button'
                        className='SidebarLink AgentSidebarSection__link'
                        onClick={(e) => {
                            // Suppress duplicate navigation on the second click of a double-click,
                            // and do not re-navigate when the thread is already open in the center view.
                            // (If selected only via RHS on a channel route, still allow opening center view.)
                            if (e.detail >= 2 || isOpenInCenter) {
                                return;
                            }
                            onOpen(thread);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'F2') {
                                e.preventDefault();
                                onStartRename(thread.id);
                            }
                        }}
                        title={displayTitle}
                        data-testid={`agent-sidebar-thread-btn-${thread.id}`}
                    >
                        <ThreadStatusIndicator
                            threadId={thread.id}
                            status={status}
                            driverKind={thread.driver_kind}
                        />
                        <span
                            className='SidebarChannelLinkLabel_wrapper AgentSidebarSection__labelWrap'
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                e.preventDefault();
                                onStartRename(thread.id);
                            }}
                            data-testid={`agent-sidebar-thread-title-${thread.id}`}
                        >
                            <span className='SidebarChannelLinkLabel AgentSidebarSection__label'>
                                {displayTitle}
                            </span>
                        </span>
                        {showUnread && (
                            <span
                                className='AgentSidebarSection__unreadDot'
                                aria-label={formatMessage({
                                    id: 'agent_harness.sidebar.completed_unread',
                                    defaultMessage: 'Completed, unread',
                                })}
                                data-testid={`agent-sidebar-unread-dot-${thread.id}`}
                            />
                        )}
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
                </>
            )}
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

    // Compute live status map, terminal outcomes & unread completed map for all active threads.
    const activeStatusById = useSelector(getActiveAgentThreadStatuses);
    const lastOutcomeById = useSelector(getAgentLastRunOutcomeByThreadId);
    const reduxUnreadById = useSelector(getUnreadAgentThreadIds);
    const reduxUnreadRef = useRef(reduxUnreadById);
    reduxUnreadRef.current = reduxUnreadById;

    const storageKey = useMemo(() => {
        const basePath = typeof window === 'undefined' ? '' : (window as Window & {basename?: string}).basename;
        return buildThreadOrderStorageKey(currentUserId, basePath);
    }, [currentUserId]);

    const unreadStorageKey = useMemo(() => {
        const basePath = typeof window === 'undefined' ? '' : (window as Window & {basename?: string}).basename;
        return buildUnreadThreadsStorageKey(currentUserId, basePath);
    }, [currentUserId]);

    const [collapsed, setCollapsed] = useState(false);
    const [showAllActive, setShowAllActive] = useState(false);
    const [archivedExpanded, setArchivedExpanded] = useState(false);
    const [busyThreads, setBusyThreads] = useState<Record<string, boolean>>({});
    const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
    const sidebarEditSessionRef = useRef(0);
    const [confirmArchiveThread, setConfirmArchiveThread] = useState<AgentThread | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [manualOrder, setManualOrder] = useState<string[]>(() => loadStoredThreadOrder(storageKey).order);
    const [storedUnreadById, setStoredUnreadById] = useState<Record<string, true>>(() => loadStoredUnreadThreadIds(unreadStorageKey));

    const prevStatusByIdRef = useRef<Record<string, AgentThreadStatus>>({});
    const pendingOutcomeThreadIdsRef = useRef<Set<string>>(new Set());
    const storageVersionRef = useRef(0);
    const dragSnapshotRef = useRef<{
        visibleIds: string[];
        storageVersion: number;
    } | null>(null);
    const [frozenDragVisibleIds, setFrozenDragVisibleIds] = useState<string[] | null>(null);
    const lastAutoExpandedArchivedIdRef = useRef<string>('');

    // Reload stored manual order & unread markers whenever the active account / storageKey changes.
    useEffect(() => {
        storageVersionRef.current += 1;
        setManualOrder(loadStoredThreadOrder(storageKey).order);
    }, [storageKey]);

    useEffect(() => {
        pendingOutcomeThreadIdsRef.current.clear();
        setStoredUnreadById(loadStoredUnreadThreadIds(unreadStorageKey));
    }, [unreadStorageKey]);

    const prevReduxUnreadRef = useRef<Record<string, true>>({});

    // Sync newly arrived Redux unread completions into localStorage (reading fresh storage first
    // so another tab's mark-as-read is never overwritten) and clear when a thread restarts.
    useEffect(() => {
        const prevRedux = prevReduxUnreadRef.current;
        const newlyAdded: string[] = [];
        for (const id of Object.keys(reduxUnreadById)) {
            if (reduxUnreadById[id] && !prevRedux[id] && id !== selectedThreadId) {
                newlyAdded.push(id);
            }
        }
        prevReduxUnreadRef.current = reduxUnreadById;

        const restartingIds = Object.keys(storedUnreadById).filter((id) => isBusyAgentThreadStatus(activeStatusById[id]));
        if (newlyAdded.length === 0 && restartingIds.length === 0) {
            return;
        }

        const fresh = loadStoredUnreadThreadIds(unreadStorageKey);
        let changed = false;
        for (const id of newlyAdded) {
            if (!fresh[id]) {
                fresh[id] = true;
                changed = true;
            }
        }
        for (const id of restartingIds) {
            if (fresh[id]) {
                delete fresh[id];
                changed = true;
            }
        }
        if (changed) {
            saveStoredUnreadThreadIds(unreadStorageKey, fresh);
            setStoredUnreadById(fresh);
        }
    }, [reduxUnreadById, activeStatusById, selectedThreadId, unreadStorageKey, storedUnreadById]);

    // Detect background threads transitioning from running/waiting -> idle (e.g. via poll/detail refresh)
    // and mark them as completed-unread ONLY once a terminal 'completed' outcome is confirmed.
    // If status flips to 'idle' before the outcome event/detail arrives, hold the thread ID in
    // pendingOutcomeThreadIdsRef and reconcile once lastOutcomeById[id] arrives.
    useEffect(() => {
        const prev = prevStatusByIdRef.current;
        const pending = pendingOutcomeThreadIdsRef.current;
        const newlyCompleted: string[] = [];

        for (const [id, nextStatus] of Object.entries(activeStatusById)) {
            const prevStatus = prev[id];
            const outcome = lastOutcomeById[id];

            if (id === selectedThreadId || isBusyAgentThreadStatus(nextStatus)) {
                pending.delete(id);
                continue;
            }

            if (isBusyAgentThreadStatus(prevStatus) && nextStatus === 'idle') {
                if (outcome === 'completed') {
                    pending.delete(id);
                    newlyCompleted.push(id);
                } else if (outcome === 'interrupted' || outcome === 'failed') {
                    pending.delete(id);
                } else {
                    pending.add(id);
                }
            } else if (pending.has(id) && nextStatus === 'idle') {
                if (outcome === 'completed') {
                    pending.delete(id);
                    newlyCompleted.push(id);
                } else if (outcome === 'interrupted' || outcome === 'failed') {
                    pending.delete(id);
                }
            }
        }

        for (const id of Array.from(pending)) {
            if (!activeStatusById[id]) {
                pending.delete(id);
            }
        }

        prevStatusByIdRef.current = activeStatusById;

        if (newlyCompleted.length > 0) {
            for (const id of newlyCompleted) {
                dispatch(markAgentThreadUnread(id));
            }
            const fresh = loadStoredUnreadThreadIds(unreadStorageKey);
            let changed = false;
            for (const id of newlyCompleted) {
                if (!fresh[id]) {
                    fresh[id] = true;
                    changed = true;
                }
            }
            if (changed) {
                saveStoredUnreadThreadIds(unreadStorageKey, fresh);
                setStoredUnreadById(fresh);
            }
        }
    }, [activeStatusById, lastOutcomeById, selectedThreadId, dispatch, unreadStorageKey]);

    // Clear unread indicator as soon as the user selects/views that thread.
    useEffect(() => {
        if (!selectedThreadId) {
            return;
        }
        if (reduxUnreadById[selectedThreadId]) {
            dispatch(markAgentThreadRead(selectedThreadId));
        }
        const fresh = loadStoredUnreadThreadIds(unreadStorageKey);
        if (fresh[selectedThreadId] || storedUnreadById[selectedThreadId]) {
            delete fresh[selectedThreadId];
            saveStoredUnreadThreadIds(unreadStorageKey, fresh);
            setStoredUnreadById(fresh);
        }
    }, [selectedThreadId, reduxUnreadById, storedUnreadById, dispatch, unreadStorageKey]);

    const effectiveUnreadById = useMemo(() => {
        const merged: Record<string, true> = {};
        for (const id of Object.keys(storedUnreadById)) {
            if (storedUnreadById[id] && id !== selectedThreadId) {
                merged[id] = true;
            }
        }
        for (const id of Object.keys(reduxUnreadById)) {
            if (reduxUnreadById[id] && id !== selectedThreadId) {
                merged[id] = true;
            }
        }
        return merged;
    }, [storedUnreadById, reduxUnreadById, selectedThreadId]);

    // Sync manual thread order and unread markers across same-browser tabs via window 'storage' events.
    useEffect(() => {
        if ((!storageKey && !unreadStorageKey) || typeof window === 'undefined') {
            return undefined;
        }
        const onStorage = (e: StorageEvent) => {
            if (storageKey && e.key === storageKey) {
                storageVersionRef.current += 1;
                setManualOrder(loadStoredThreadOrder(storageKey).order);
                return;
            }
            if (unreadStorageKey && e.key === unreadStorageKey) {
                const latest = loadStoredUnreadThreadIds(unreadStorageKey);
                setStoredUnreadById(latest);
                const currentReduxUnread = reduxUnreadRef.current;
                for (const id of Object.keys(currentReduxUnread)) {
                    if (currentReduxUnread[id] && !latest[id]) {
                        dispatch(markAgentThreadRead(id));
                    }
                }
            }
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
    }, [storageKey, unreadStorageKey, dispatch]);

    useEffect(() => {
        if (!enabled) {
            return;
        }
        dispatch(fetchHarnessThreads(false));
        dispatch(fetchHarnessProviders());
    }, [dispatch, enabled]);

    // Prune stale/archived IDs from manualOrder & unread markers ONLY after a complete active-list reconciliation.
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
        const fresh = loadStoredUnreadThreadIds(unreadStorageKey);
        const prunedFresh: Record<string, true> = {};
        let storageChanged = false;
        for (const id of Object.keys(fresh)) {
            if (fresh[id] && activeIds.has(id)) {
                prunedFresh[id] = true;
            } else {
                storageChanged = true;
            }
        }
        if (storageChanged) {
            saveStoredUnreadThreadIds(unreadStorageKey, prunedFresh);
        }
        setStoredUnreadById((prev) => {
            const prevKeys = Object.keys(prev);
            const nextKeys = Object.keys(prunedFresh);
            if (prevKeys.length === nextKeys.length && nextKeys.every((id) => prev[id])) {
                return prev;
            }
            return prunedFresh;
        });
    }, [activeLoaded, activeThreads, storageKey, unreadStorageKey]);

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
            unreadThreadIds: effectiveUnreadById,
            limit: DEFAULT_VISIBLE_ACTIVE_THREADS,
        }),
        [orderedActiveThreads, showAllActive, collapsed, selectedThreadId, activeStatusById, effectiveUnreadById],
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

    const handleStartRename = useCallback((threadId: string) => {
        sidebarEditSessionRef.current += 1;
        setEditingThreadId(threadId);
    }, []);

    const handleEndRename = useCallback((threadId: string) => {
        setEditingThreadId((prev) => (prev === threadId ? null : prev));
    }, []);

    const handleRenameThread = useCallback(async (threadId: string, nextTitle: string): Promise<string | null> => {
        const res = await dispatch(updateHarnessThread(threadId, {title: nextTitle}));
        if (res.error) {
            return (res.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.rename.error',
                defaultMessage: 'Failed to rename thread.',
            });
        }
        return null;
    }, [dispatch, formatMessage]);

    const handleOpenThread = useCallback((thread: AgentThread) => {
        dispatch(markAgentThreadRead(thread.id));
        const fresh = loadStoredUnreadThreadIds(unreadStorageKey);
        if (fresh[thread.id] || storedUnreadById[thread.id]) {
            delete fresh[thread.id];
            saveStoredUnreadThreadIds(unreadStorageKey, fresh);
            setStoredUnreadById(fresh);
        }
        dispatch(openAgentThread(thread));
    }, [dispatch, unreadStorageKey, storedUnreadById]);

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
                                id='agent_harness.sidebar.agent_settings'
                                defaultMessage='Agent settings'
                            />
                        }
                    >
                        <button
                            type='button'
                            className='SidebarChannelGroupHeader_addButton AgentSidebarSection__headerBtn'
                            aria-haspopup='dialog'
                            aria-label={formatMessage({
                                id: 'agent_harness.sidebar.agent_settings',
                                defaultMessage: 'Agent settings',
                            })}
                            onClick={(e) => {
                                e.stopPropagation();
                                dispatch(openModal({
                                    modalId: ModalIdentifiers.AGENT_ENVIRONMENT,
                                    dialogType: AgentEnvironmentModal,
                                    dialogProps: {initialTab: 'providers'},
                                }));
                            }}
                            data-testid='agent-sidebar-settings-btn'
                        >
                            <SettingsOutlineIcon size={15}/>
                        </button>
                    </WithTooltip>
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
                                        const isOpenInCenter = Boolean(activeRouteThreadId && activeRouteThreadId === thread.id);
                                        const status = activeStatusById[thread.id] ?? 'idle';
                                        const isUnread = Boolean(effectiveUnreadById[thread.id]);
                                        return (
                                            <Draggable
                                                key={thread.id}
                                                draggableId={`agent-thread-${thread.id}`}
                                                index={index}
                                                isDragDisabled={editingThreadId === thread.id}
                                            >
                                                {(draggableProvided, draggableSnapshot) => (
                                                    <AgentSidebarThreadRow
                                                        thread={thread}
                                                        status={status}
                                                        isSelected={isSelected}
                                                        isOpenInCenter={isOpenInCenter}
                                                        isUnread={isUnread}
                                                        isEditing={editingThreadId === thread.id}
                                                        sidebarEditSessionRef={sidebarEditSessionRef}
                                                        busy={Boolean(busyThreads[thread.id])}
                                                        draggableProvided={draggableProvided}
                                                        draggableSnapshot={draggableSnapshot}
                                                        onOpen={handleOpenThread}
                                                        onStartRename={handleStartRename}
                                                        onEndRename={handleEndRename}
                                                        onRename={handleRenameThread}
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
                                    const isOpenInCenter = Boolean(activeRouteThreadId && activeRouteThreadId === thread.id);
                                    return (
                                        <AgentSidebarThreadRow
                                            key={thread.id}
                                            thread={thread}
                                            status='idle'
                                            isSelected={isSelected}
                                            isOpenInCenter={isOpenInCenter}
                                            isEditing={editingThreadId === thread.id}
                                            sidebarEditSessionRef={sidebarEditSessionRef}
                                            busy={Boolean(busyThreads[thread.id])}
                                            onOpen={handleOpenThread}
                                            onStartRename={handleStartRename}
                                            onEndRename={handleEndRename}
                                            onRename={handleRenameThread}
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
                            isOpenInCenter={Boolean(activeRouteThreadId && activeRouteThreadId === selectedArchivedThread.id)}
                            isEditing={editingThreadId === selectedArchivedThread.id}
                            sidebarEditSessionRef={sidebarEditSessionRef}
                            busy={Boolean(busyThreads[selectedArchivedThread.id])}
                            onOpen={handleOpenThread}
                            onStartRename={handleStartRename}
                            onEndRename={handleEndRename}
                            onRename={handleRenameThread}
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
