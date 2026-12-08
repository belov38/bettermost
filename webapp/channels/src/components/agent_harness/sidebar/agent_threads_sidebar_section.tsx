// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DragDropContext, Draggable, Droppable} from '@hello-pangea/dnd';
import type {DragStart, DraggableProvided, DraggableStateSnapshot, DropResult} from '@hello-pangea/dnd';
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
    CloseIcon,
    DotsHorizontalIcon,
    LayersOutlineIcon,
    PlusIcon,
} from '@mattermost/compass-icons/components';
import {WithTooltip} from '@mattermost/shared/components/tooltip';
import type {AgentThread, AgentThreadStatus} from '@mattermost/types/agent_harness';

import {getCurrentTeam} from 'mattermost-redux/selectors/entities/teams';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    archiveHarnessThread,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessThreads,
    getNewAgentThreadRoute,
    markAgentThreadRead,
    markAgentThreadUnread,
    openAgentSettings,
    openAgentThread,
    unarchiveHarnessThread,
    updateHarnessThread,
} from 'actions/agent_harness';
import {openModal} from 'actions/views/modals';
import {getSelectedPostId} from 'selectors/rhs';
import {
    areAgentProvidersLoaded,
    getActiveAgentThreadStatuses,
    getActivePrivateAgentThreads,
    getAgentArchivedThreadsError,
    getAgentEnvironment,
    getAgentLastRunOutcomeByThreadId,
    getAgentThreadById,
    getArchivedPrivateAgentThreads,
    getEligibleAgentProviders,
    getUnreadAgentThreadIds,
    isAgentActiveThreadsLoaded,
    isAgentArchivedThreadsLoaded,
    isAgentArchivedThreadsLoading,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import {
    loadAgentSoundEnabled,
    subscribeAgentSoundPreference,
} from 'components/agent_harness/agent_sound_preference';
import NewAgentThreadModal from 'components/agent_harness/new_thread_modal/new_agent_thread_modal';
import {isEnvironmentOfflineBlocking} from 'components/agent_harness/provider_eligibility';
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

export const UNDO_ARCHIVE_TIMEOUT_MS = 5000;

const GROUP_PREF_KEY_PREFIX = 'bm_agent_sidebar_group_v1:';
const RESERVED_AGENT_ROUTE_SEGMENTS = new Set(['new', 'schedules', 'runs']);

export type AttentionGroupKey = 'needs_you' | 'working' | 'active';

export type AttentionGroupedThreads = {
    needs_you: AgentThread[];
    working: AgentThread[];
    active: AgentThread[];
};

export function groupThreadsByAttention(
    threads: readonly AgentThread[],
    statusById: Record<string, AgentThreadStatus>,
): AttentionGroupedThreads {
    const grouped: AttentionGroupedThreads = {
        needs_you: [],
        working: [],
        active: [],
    };
    for (const thread of threads) {
        const status = statusById[thread.id] ?? 'idle';
        if (status === 'waiting_input' || status === 'waiting_approval') {
            grouped.needs_you.push(thread);
        } else if (status === 'running') {
            grouped.working.push(thread);
        } else {
            grouped.active.push(thread);
        }
    }
    return grouped;
}

export type AgentCueKind = 'needs_attention' | 'completed';

type WindowWithWebkitAudio = Window & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
};

let cachedCueAudioCtx: AudioContext | null = null;
let cachedCueAudioCtor: typeof AudioContext | null = null;

/**
 * Plays a gentle dual-tone Web Audio chime for Cowork attention events:
 * - `needs_attention`: soft rising C5 -> E5 pair when an agent waits for input/approval
 * - `completed`: warm D5 -> G5 resolution pair when a background thread finishes
 * Silently no-ops if AudioContext is unavailable or blocked, with zero console noise.
 */
export function playAgentAttentionCue(kind: AgentCueKind): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    try {
        const win = window as WindowWithWebkitAudio;
        const AudioCtx = win.AudioContext || win.webkitAudioContext;
        if (typeof AudioCtx !== 'function') {
            return false;
        }
        if (!cachedCueAudioCtx || cachedCueAudioCtor !== AudioCtx || cachedCueAudioCtx.state === 'closed') {
            cachedCueAudioCtx = new AudioCtx();
            cachedCueAudioCtor = AudioCtx;
        }
        const ctx = cachedCueAudioCtx;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
            ctx.resume().catch(() => {});
        }
        const now = ctx.currentTime;
        const notes = kind === 'needs_attention' ?
            [{freq: 523.25, offset: 0, peak: 0.045, duration: 0.19}, {freq: 659.25, offset: 0.11, peak: 0.045, duration: 0.22}] :
            [{freq: 587.33, offset: 0, peak: 0.04, duration: 0.18}, {freq: 783.99, offset: 0.1, peak: 0.04, duration: 0.24}];

        for (const note of notes) {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(note.freq, now + note.offset);
            gain.gain.setValueAtTime(0.0001, now + note.offset);
            gain.gain.exponentialRampToValueAtTime(note.peak, now + note.offset + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + note.offset + note.duration);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + note.offset);
            osc.stop(now + note.offset + note.duration + 0.01);
        }
        return true;
    } catch {
        return false;
    }
}

function loadBooleanPref(key: string, fallback: boolean): boolean {
    if (!key || typeof window === 'undefined') {
        return fallback;
    }
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === 'true') {
            return true;
        }
        if (raw === 'false') {
            return false;
        }
        return fallback;
    } catch {
        return fallback;
    }
}

function saveBooleanPref(key: string, value: boolean): void {
    if (!key || typeof window === 'undefined') {
        return;
    }
    try {
        window.localStorage.setItem(key, value ? 'true' : 'false');
    } catch {
        // Ignore storage errors gracefully.
    }
}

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
    const environment = useSelector(getAgentEnvironment);
    const providersLoaded = useSelector(areAgentProvidersLoaded);
    const eligibleProviders = useSelector(getEligibleAgentProviders);
    const currentTeam = useSelector(getCurrentTeam);
    const selectedPostId = useSelector(getSelectedPostId);

    const activeRouteThreadId = useMemo(() => {
        const match = matchPath<{threadId?: string}>(location.pathname, {
            path: '/:team/agents/:threadId',
            exact: false,
        });
        const seg = match?.params?.threadId;
        if (!seg || RESERVED_AGENT_ROUTE_SEGMENTS.has(seg.toLowerCase())) {
            return '';
        }
        return seg;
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

    const groupPrefKey = useMemo(
        () => (currentUserId ? `${GROUP_PREF_KEY_PREFIX}${currentUserId}` : ''),
        [currentUserId],
    );

    const [collapsed, setCollapsed] = useState(false);
    const [showAllActive, setShowAllActive] = useState(false);
    const [archivedExpanded, setArchivedExpanded] = useState(false);
    const [sectionMenuOpen, setSectionMenuOpen] = useState(false);
    const sectionMenuRef = useRef<HTMLDivElement | null>(null);
    const [groupByAttention, setGroupByAttention] = useState<boolean>(() => loadBooleanPref(groupPrefKey, false));
    const [soundEnabled, setSoundEnabled] = useState<boolean>(() => loadAgentSoundEnabled(currentUserId));
    const [undoArchive, setUndoArchive] = useState<{threadId: string; title: string} | null>(null);
    const undoArchiveTimerRef = useRef<number | null>(null);
    const [busyThreads, setBusyThreads] = useState<Record<string, boolean>>({});
    const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
    const sidebarEditSessionRef = useRef(0);
    const [confirmArchiveThread, setConfirmArchiveThread] = useState<AgentThread | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [manualOrder, setManualOrder] = useState<string[]>(() => loadStoredThreadOrder(storageKey).order);
    const [storedUnreadById, setStoredUnreadById] = useState<Record<string, true>>(() => loadStoredUnreadThreadIds(unreadStorageKey));

    const prevStatusByIdRef = useRef<Record<string, AgentThreadStatus>>({});
    const hasInitializedStatusRef = useRef(false);
    const cuedCompletedIdsRef = useRef<Set<string>>(new Set());
    const userInteractedRef = useRef(false);
    const soundEnabledRef = useRef(soundEnabled);
    soundEnabledRef.current = soundEnabled;
    const pendingOutcomeThreadIdsRef = useRef<Set<string>>(new Set());
    const storageVersionRef = useRef(0);
    const dragSnapshotRef = useRef<{
        visibleIds: string[];
        droppableId: string;
        groupKey?: AttentionGroupKey;
        groupedThreads?: AttentionGroupedThreads;
        storageVersion: number;
    } | null>(null);
    const [frozenDragVisibleIds, setFrozenDragVisibleIds] = useState<string[] | null>(null);
    const [frozenGroupedThreads, setFrozenGroupedThreads] = useState<AttentionGroupedThreads | null>(null);
    const lastAutoExpandedArchivedIdRef = useRef<string>('');

    // Reload stored manual order, unread markers & UI preferences whenever the active account changes.
    useEffect(() => {
        storageVersionRef.current += 1;
        setManualOrder(loadStoredThreadOrder(storageKey).order);
    }, [storageKey]);

    useEffect(() => {
        setGroupByAttention(loadBooleanPref(groupPrefKey, false));
    }, [groupPrefKey]);

    useEffect(() => {
        setSoundEnabled(loadAgentSoundEnabled(currentUserId));
        return subscribeAgentSoundPreference(currentUserId, (next) => {
            setSoundEnabled(next);
        });
    }, [currentUserId]);

    useEffect(() => {
        if (!sectionMenuOpen || typeof document === 'undefined') {
            return undefined;
        }
        const handleOutsideClick = (event: MouseEvent) => {
            if (sectionMenuRef.current && !sectionMenuRef.current.contains(event.target as Node)) {
                setSectionMenuOpen(false);
            }
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setSectionMenuOpen(false);
            }
        };
        document.addEventListener('mousedown', handleOutsideClick);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handleOutsideClick);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [sectionMenuOpen]);

    useEffect(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const markInteracted = () => {
            userInteractedRef.current = true;
        };
        window.addEventListener('pointerdown', markInteracted, {passive: true});
        window.addEventListener('keydown', markInteracted, {passive: true});
        return () => {
            window.removeEventListener('pointerdown', markInteracted);
            window.removeEventListener('keydown', markInteracted);
        };
    }, []);

    useEffect(() => {
        return () => {
            if (undoArchiveTimerRef.current !== null) {
                window.clearTimeout(undoArchiveTimerRef.current);
            }
        };
    }, []);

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
        const uncuedReduxCompleted = newlyAdded.filter((id) => !cuedCompletedIdsRef.current.has(id));
        if (uncuedReduxCompleted.length > 0 && hasInitializedStatusRef.current && userInteractedRef.current && soundEnabledRef.current) {
            for (const id of uncuedReduxCompleted) {
                cuedCompletedIdsRef.current.add(id);
            }
            playAgentAttentionCue('completed');
        }
    }, [reduxUnreadById, activeStatusById, selectedThreadId, unreadStorageKey, storedUnreadById]);

    // Detect background threads transitioning from running/waiting -> idle (e.g. via poll/detail refresh)
    // and mark them as completed-unread ONLY once a terminal 'completed' outcome is confirmed.
    // Also trigger optional gentle Web Audio cue on attention/completion transitions after user interaction.
    useEffect(() => {
        const prev = prevStatusByIdRef.current;
        const initialized = hasInitializedStatusRef.current;
        const pending = pendingOutcomeThreadIdsRef.current;
        const newlyCompleted: string[] = [];
        let newlyNeedsAttention = false;

        for (const [id, nextStatus] of Object.entries(activeStatusById)) {
            const prevStatus = prev[id];
            const outcome = lastOutcomeById[id];

            if (isBusyAgentThreadStatus(nextStatus)) {
                cuedCompletedIdsRef.current.delete(id);
            }

            const isWaiting = nextStatus === 'waiting_input' || nextStatus === 'waiting_approval';
            const wasWaiting = prevStatus === 'waiting_input' || prevStatus === 'waiting_approval';
            if (initialized && isWaiting && !wasWaiting) {
                newlyNeedsAttention = true;
            }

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
        hasInitializedStatusRef.current = true;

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

        if (initialized && userInteractedRef.current && soundEnabledRef.current) {
            if (newlyNeedsAttention) {
                playAgentAttentionCue('needs_attention');
            } else {
                const uncuedCompleted = newlyCompleted.filter((id) => !cuedCompletedIdsRef.current.has(id));
                if (uncuedCompleted.length > 0) {
                    for (const id of uncuedCompleted) {
                        cuedCompletedIdsRef.current.add(id);
                    }
                    playAgentAttentionCue('completed');
                }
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
        dispatch(fetchHarnessEnvironment());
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
        if (frozenDragVisibleIds && dragSnapshotRef.current?.droppableId === 'agent-active-threads') {
            const byId = new Map(orderedActiveThreads.map((t) => [t.id, t]));
            return frozenDragVisibleIds.map((id) => byId.get(id)).filter((t): t is AgentThread => Boolean(t));
        }
        return activeProjection.visible;
    }, [frozenDragVisibleIds, activeProjection.visible, orderedActiveThreads]);

    const liveGroupedVisibleThreads = useMemo(
        () => groupThreadsByAttention(visibleActiveThreads, activeStatusById),
        [visibleActiveThreads, activeStatusById],
    );

    const groupedVisibleThreads = useMemo<AttentionGroupedThreads>(() => {
        if (!frozenGroupedThreads) {
            return liveGroupedVisibleThreads;
        }
        const byId = new Map(orderedActiveThreads.map((t) => [t.id, t]));
        const hydrate = (rows: AgentThread[]) => rows.map((row) => byId.get(row.id) ?? row);
        return {
            needs_you: hydrate(frozenGroupedThreads.needs_you),
            working: hydrate(frozenGroupedThreads.working),
            active: hydrate(frozenGroupedThreads.active),
        };
    }, [frozenGroupedThreads, liveGroupedVisibleThreads, orderedActiveThreads]);

    const needsYouCount = useMemo(
        () => activeThreads.filter((t) => {
            const st = activeStatusById[t.id];
            return st === 'waiting_input' || st === 'waiting_approval';
        }).length,
        [activeThreads, activeStatusById],
    );

    const handleDragStart = useCallback((start: DragStart) => {
        const droppableId = start.source.droppableId;
        let groupKey: AttentionGroupKey | undefined;
        if (droppableId === 'agent-active-group-needs_you') {
            groupKey = 'needs_you';
        } else if (droppableId === 'agent-active-group-working') {
            groupKey = 'working';
        } else if (droppableId === 'agent-active-group-active') {
            groupKey = 'active';
        }

        if (groupKey) {
            const snapshotGroups: AttentionGroupedThreads = {
                needs_you: [...liveGroupedVisibleThreads.needs_you],
                working: [...liveGroupedVisibleThreads.working],
                active: [...liveGroupedVisibleThreads.active],
            };
            const visibleIds = snapshotGroups[groupKey].map((t) => t.id);
            dragSnapshotRef.current = {
                visibleIds,
                droppableId,
                groupKey,
                groupedThreads: snapshotGroups,
                storageVersion: storageVersionRef.current,
            };
            setFrozenDragVisibleIds(visibleIds);
            setFrozenGroupedThreads(snapshotGroups);
            return;
        }

        const visibleIds = activeProjection.visible.map((t) => t.id);
        dragSnapshotRef.current = {
            visibleIds,
            droppableId,
            storageVersion: storageVersionRef.current,
        };
        setFrozenDragVisibleIds(visibleIds);
        setFrozenGroupedThreads(null);
    }, [activeProjection.visible, liveGroupedVisibleThreads]);

    const handleDragEnd = useCallback((result: DropResult) => {
        const snapshot = dragSnapshotRef.current;
        dragSnapshotRef.current = null;
        setFrozenDragVisibleIds(null);
        setFrozenGroupedThreads(null);

        if (!snapshot || !result.destination) {
            return;
        }
        if (result.source.droppableId !== result.destination.droppableId) {
            return;
        }
        if (result.source.droppableId !== snapshot.droppableId) {
            return;
        }
        if (result.source.index === result.destination.index) {
            return;
        }

        // Cancel without saving if another tab changed the order mid-drag.
        if (snapshot.storageVersion !== storageVersionRef.current) {
            return;
        }

        // In grouped mode, cancel cleanly if the dragged group's live membership changed mid-drag.
        if (snapshot.groupKey) {
            const currentGroupIds = liveGroupedVisibleThreads[snapshot.groupKey].map((t) => t.id);
            const snapshotIdSet = new Set(snapshot.visibleIds);
            const membershipChanged =
                currentGroupIds.length !== snapshot.visibleIds.length ||
                currentGroupIds.some((id) => !snapshotIdSet.has(id));
            if (membershipChanged) {
                return;
            }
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
    }, [liveGroupedVisibleThreads, orderedActiveThreads, persistManualOrder]);

    const handleToggleGroupByAttention = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        setSectionMenuOpen(false);
        setGroupByAttention((prev) => {
            const next = !prev;
            saveBooleanPref(groupPrefKey, next);
            return next;
        });
    }, [groupPrefKey]);

    const handleToggleArchivedDisclosure = useCallback(() => {
        setSectionMenuOpen(false);
        const next = !archivedExpanded;
        setArchivedExpanded(next);
        if (next && !archivedLoaded && !archivedLoading) {
            dispatch(fetchHarnessThreads(true));
        }
    }, [archivedExpanded, dispatch, archivedLoaded, archivedLoading]);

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

    const dismissUndoArchive = useCallback(() => {
        if (undoArchiveTimerRef.current !== null) {
            window.clearTimeout(undoArchiveTimerRef.current);
            undoArchiveTimerRef.current = null;
        }
        setUndoArchive(null);
    }, []);

    const performArchiveThread = useCallback(async (threadId: string) => {
        const archivedTitle = activeThreads.find((t) => t.id === threadId)?.title || '';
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

        // Show brief 5-second inline "Archived · Undo" bar so accidental archive is one click to reverse.
        if (undoArchiveTimerRef.current !== null) {
            window.clearTimeout(undoArchiveTimerRef.current);
        }
        setUndoArchive({threadId, title: archivedTitle});
        undoArchiveTimerRef.current = window.setTimeout(() => {
            setUndoArchive(null);
            undoArchiveTimerRef.current = null;
        }, UNDO_ARCHIVE_TIMEOUT_MS);

        // Follow the selected thread into Archived so selection remains visible.
        if (threadId === selectedThreadId) {
            setArchivedExpanded(true);
            if (!archivedLoaded && !archivedLoading) {
                dispatch(fetchHarnessThreads(true));
            }
        }
    }, [activeThreads, dispatch, formatMessage, storageKey, selectedThreadId, archivedLoaded, archivedLoading]);

    const handleArchiveRequest = useCallback((thread: AgentThread, status: AgentThreadStatus) => {
        if (isBusyAgentThreadStatus(status)) {
            setConfirmArchiveThread(thread);
            return;
        }
        performArchiveThread(thread.id);
    }, [performArchiveThread]);

    const handleUnarchiveThread = useCallback(async (threadId: string) => {
        if (undoArchive?.threadId === threadId) {
            dismissUndoArchive();
        }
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
    }, [undoArchive?.threadId, dismissUndoArchive, dispatch, formatMessage, persistManualOrder, orderedActiveThreads]);

    const handleUndoArchive = useCallback(() => {
        if (!undoArchive) {
            return;
        }
        const targetId = undoArchive.threadId;
        dismissUndoArchive();
        handleUnarchiveThread(targetId);
    }, [undoArchive, dismissUndoArchive, handleUnarchiveThread]);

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

    const renderDraggableThreadRow = (thread: AgentThread, index: number) => {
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
    };

    const attentionSections: Array<{
        key: AttentionGroupKey;
        droppableId: string;
        testId: string;
        label: string;
        threads: AgentThread[];
    }> = [
        {
            key: 'needs_you',
            droppableId: 'agent-active-group-needs_you',
            testId: 'agent-sidebar-group-needs-you',
            label: formatMessage({id: 'agent_harness.sidebar.group.needs_you', defaultMessage: 'Needs you'}),
            threads: groupedVisibleThreads.needs_you,
        },
        {
            key: 'working',
            droppableId: 'agent-active-group-working',
            testId: 'agent-sidebar-group-working',
            label: formatMessage({id: 'agent_harness.sidebar.group.working', defaultMessage: 'Working'}),
            threads: groupedVisibleThreads.working,
        },
        {
            key: 'active',
            droppableId: 'agent-active-group-active',
            testId: 'agent-sidebar-group-active',
            label: formatMessage({id: 'agent_harness.sidebar.group.active', defaultMessage: 'Active / Done'}),
            threads: groupedVisibleThreads.active,
        },
    ];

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
                    {collapsed && needsYouCount > 0 && (
                        <span
                            className='AgentSidebarSection__needsYouPill'
                            data-testid='agent-sidebar-needs-you-pill'
                        >
                            <FormattedMessage
                                id='agent_harness.sidebar.needs_you_count'
                                defaultMessage='{count} needs you'
                                values={{count: needsYouCount}}
                            />
                        </span>
                    )}
                </button>
                <div
                    className={classNames('AgentSidebarSection__headerActions', {
                        'AgentSidebarSection__headerActions--menuOpen': sectionMenuOpen,
                    })}
                >
                    <div
                        className='AgentSidebarSection__overflowWrap'
                        ref={sectionMenuRef}
                    >
                        <WithTooltip
                            title={
                                <FormattedMessage
                                    id='agent_harness.sidebar.section_options'
                                    defaultMessage='Agent thread options'
                                />
                            }
                        >
                            <button
                                type='button'
                                className={classNames('SidebarChannelGroupHeader_addButton AgentSidebarSection__headerBtn AgentSidebarSection__overflowBtn', {
                                    'AgentSidebarSection__headerBtn--active': sectionMenuOpen || groupByAttention || archivedExpanded,
                                })}
                                aria-haspopup='menu'
                                aria-expanded={sectionMenuOpen}
                                aria-label={formatMessage({
                                    id: 'agent_harness.sidebar.section_options',
                                    defaultMessage: 'Agent thread options',
                                })}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setSectionMenuOpen((prev) => !prev);
                                }}
                                data-testid='agent-sidebar-overflow-btn'
                            >
                                <DotsHorizontalIcon size={15}/>
                            </button>
                        </WithTooltip>
                        {sectionMenuOpen && (
                            <div
                                className='AgentSidebarSection__overflowMenu'
                                role='menu'
                                data-testid='agent-sidebar-overflow-menu'
                            >
                                <button
                                    type='button'
                                    role='menuitemcheckbox'
                                    aria-checked={groupByAttention}
                                    className='AgentSidebarSection__overflowItem'
                                    onClick={handleToggleGroupByAttention}
                                    data-testid='agent-sidebar-group-toggle'
                                >
                                    <LayersOutlineIcon size={14}/>
                                    <span>
                                        {groupByAttention ? (
                                            <FormattedMessage
                                                id='agent_harness.sidebar.ungroup_threads'
                                                defaultMessage='Show flat list'
                                            />
                                        ) : (
                                            <FormattedMessage
                                                id='agent_harness.sidebar.group_by_status'
                                                defaultMessage='Group by status'
                                            />
                                        )}
                                    </span>
                                </button>
                                <button
                                    type='button'
                                    role='menuitemcheckbox'
                                    aria-checked={archivedExpanded}
                                    className='AgentSidebarSection__overflowItem'
                                    onClick={handleToggleArchivedDisclosure}
                                    data-testid='agent-sidebar-archived-toggle'
                                >
                                    <ArchiveOutlineIcon size={14}/>
                                    <span>
                                        {archivedExpanded ? (
                                            <FormattedMessage
                                                id='agent_harness.sidebar.hide_archived'
                                                defaultMessage='Hide archived threads'
                                            />
                                        ) : (
                                            <FormattedMessage
                                                id='agent_harness.sidebar.show_archived'
                                                defaultMessage='Show archived threads'
                                            />
                                        )}
                                    </span>
                                </button>
                            </div>
                        )}
                    </div>
                    <WithTooltip
                        title={
                            <FormattedMessage
                                id='agent_harness.sidebar.new_thread'
                                defaultMessage='New agent thread'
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
                                defaultMessage: 'New agent thread',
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
                {!collapsed && environment && isEnvironmentOfflineBlocking(environment) && (
                    <button
                        type='button'
                        className='AgentSidebarSection__blockerChip AgentSidebarSection__blockerChip--warning'
                        onClick={() => dispatch(openAgentSettings({section: 'workspace'}))}
                        data-testid='agent-sidebar-blocker-offline'
                    >
                        <AlertCircleOutlineIcon size={13}/>
                        <span>
                            <FormattedMessage
                                id='agent_harness.sidebar.blocker_offline'
                                defaultMessage='Workspace offline'
                            />
                        </span>
                    </button>
                )}

                {!collapsed && !(environment && isEnvironmentOfflineBlocking(environment)) && providersLoaded && eligibleProviders.length === 0 && (
                    <button
                        type='button'
                        className='AgentSidebarSection__blockerChip'
                        onClick={() => dispatch(openAgentSettings({section: 'providers', intent: 'connect'}))}
                        data-testid='agent-sidebar-blocker-provider'
                    >
                        <AlertCircleOutlineIcon size={13}/>
                        <span>
                            <FormattedMessage
                                id='agent_harness.sidebar.blocker_connect_provider'
                                defaultMessage='Connect a provider'
                            />
                        </span>
                    </button>
                )}
                {!collapsed && actionError && (
                    <div
                        className='AgentSidebarSection__error'
                        role='alert'
                        data-testid='agent-sidebar-action-error'
                    >
                        {actionError}
                    </div>
                )}

                {!collapsed && undoArchive && (
                    <div
                        className='AgentSidebarSection__undoBar'
                        role='status'
                        data-testid='agent-sidebar-undo-archive'
                    >
                        <span
                            className='AgentSidebarSection__undoText'
                            title={undoArchive.title}
                        >
                            <FormattedMessage
                                id='agent_harness.sidebar.archived_notice'
                                defaultMessage='Archived'
                            />
                        </span>
                        <span
                            className='AgentSidebarSection__undoSep'
                            aria-hidden='true'
                        >
                            {'·'}
                        </span>
                        <button
                            type='button'
                            className='AgentSidebarSection__undoBtn'
                            disabled={Boolean(busyThreads[undoArchive.threadId])}
                            onClick={handleUndoArchive}
                            data-testid='agent-sidebar-undo-archive-btn'
                        >
                            <FormattedMessage
                                id='agent_harness.sidebar.undo'
                                defaultMessage='Undo'
                            />
                        </button>
                        <button
                            type='button'
                            className='AgentSidebarSection__undoDismiss'
                            onClick={dismissUndoArchive}
                            aria-label={formatMessage({
                                id: 'agent_harness.sidebar.dismiss_undo',
                                defaultMessage: 'Dismiss',
                            })}
                        >
                            <CloseIcon size={12}/>
                        </button>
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

                {visibleActiveThreads.length === 0 && !frozenGroupedThreads ? (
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
                        {groupByAttention && !collapsed ? (
                            <div
                                id='agent-active-threads-list'
                                className='AgentSidebarSection__groupedContainer'
                                data-testid='agent-sidebar-active-list'
                            >
                                {attentionSections.map((section) => {
                                    if (section.threads.length === 0) {
                                        return null;
                                    }
                                    return (
                                        <div
                                            key={section.key}
                                            className={`AgentSidebarSection__group AgentSidebarSection__group--${section.key}`}
                                            data-testid={section.testId}
                                        >
                                            <div className='AgentSidebarSection__groupLabel'>
                                                <span className='AgentSidebarSection__groupLabelText'>
                                                    {section.label}
                                                </span>
                                                <span className='AgentSidebarSection__groupCount'>
                                                    {section.threads.length}
                                                </span>
                                            </div>
                                            <Droppable droppableId={section.droppableId}>
                                                {(droppableProvided) => (
                                                    <ul
                                                        ref={droppableProvided.innerRef}
                                                        {...droppableProvided.droppableProps}
                                                        className='NavGroupContent AgentSidebarSection__list'
                                                    >
                                                        {section.threads.map((thread, index) => renderDraggableThreadRow(thread, index))}
                                                        {droppableProvided.placeholder}
                                                    </ul>
                                                )}
                                            </Droppable>
                                        </div>
                                    );
                                })}
                            </div>
                        ) : (
                            <Droppable droppableId='agent-active-threads'>
                                {(droppableProvided) => (
                                    <ul
                                        id='agent-active-threads-list'
                                        ref={droppableProvided.innerRef}
                                        {...droppableProvided.droppableProps}
                                        className='NavGroupContent AgentSidebarSection__list'
                                        data-testid='agent-sidebar-active-list'
                                    >
                                        {visibleActiveThreads.map((thread, index) => renderDraggableThreadRow(thread, index))}
                                        {droppableProvided.placeholder}
                                    </ul>
                                )}
                            </Droppable>
                        )}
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
                                id='agent_harness.sidebar.show_more_threads'
                                defaultMessage='Show {count} more {count, plural, =1 {thread} other {threads}}'
                                values={{count: activeProjection.hiddenCount}}
                            />
                        )}
                    </button>
                )}

                {!collapsed && (archivedExpanded || displayedArchivedThreads.length > 0) && (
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
                            data-testid='agent-sidebar-archived-inline-toggle'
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
