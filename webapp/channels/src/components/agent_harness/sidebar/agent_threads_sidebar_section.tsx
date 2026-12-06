// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {matchPath, useLocation} from 'react-router-dom';

import {
    AlertCircleOutlineIcon,
    ArchiveArrowUpOutlineIcon,
    ArchiveOutlineIcon,
    ClockOutlineIcon,
    PlusIcon,
} from '@mattermost/compass-icons/components';
import {WithTooltip} from '@mattermost/shared/components/tooltip';
import type {AgentThread, AgentThreadStatus} from '@mattermost/types/agent_harness';

import {getCurrentTeam} from 'mattermost-redux/selectors/entities/teams';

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
    getActivePrivateAgentThreads,
    getAgentThreadStatus,
    getArchivedPrivateAgentThreads,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import NewAgentThreadModal from 'components/agent_harness/new_thread_modal/new_agent_thread_modal';
import AgentProviderIcon from 'components/agent_harness/provider_icon';

import {getHistory} from 'utils/browser_history';
import {ModalIdentifiers} from 'utils/constants';

import type {GlobalState} from 'types/store';

import './agent_threads_sidebar_section.scss';

type ThreadRowProps = {
    thread: AgentThread;
    isSelected: boolean;
    busy: boolean;
    onOpen: (thread: AgentThread) => void;
    onArchive: (threadId: string) => void;
    onUnarchive: (threadId: string) => void;
};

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
        return (
            <span
                className='AgentSidebarSection__status AgentSidebarSection__status--waiting'
                role='status'
                aria-label={formatMessage({id: 'agent_harness.sidebar.status.waiting', defaultMessage: 'Waiting for approval'})}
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

const AgentSidebarThreadRow: React.FC<ThreadRowProps> = ({
    thread,
    isSelected,
    busy,
    onOpen,
    onArchive,
    onUnarchive,
}) => {
    const {formatMessage} = useIntl();
    const status = useSelector((state: GlobalState) => getAgentThreadStatus(state, thread.id));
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
            onArchive(thread.id);
        }
    };

    const archiveActionLabel = isArchived ? formatMessage({id: 'agent_harness.sidebar.unarchive', defaultMessage: 'Unarchive thread'}) : formatMessage({id: 'agent_harness.sidebar.archive', defaultMessage: 'Archive thread'});

    return (
        <li
            className={classNames('SidebarChannel AgentSidebarSection__item', {
                active: isSelected,
                'AgentSidebarSection__item--archived': isArchived,
            })}
            data-testid={`agent-sidebar-thread-${thread.id}`}
        >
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
    const activeThreads = useSelector(getActivePrivateAgentThreads);
    const archivedThreads = useSelector(getArchivedPrivateAgentThreads);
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

    const [collapsed, setCollapsed] = useState(false);
    const [showArchived, setShowArchived] = useState(false);
    const [busyThreads, setBusyThreads] = useState<Record<string, boolean>>({});

    useEffect(() => {
        if (!enabled) {
            return;
        }
        dispatch(fetchHarnessThreads(false));
        dispatch(fetchHarnessProviders());
    }, [dispatch, enabled]);

    const handleToggleArchived = useCallback(() => {
        setShowArchived((prev) => {
            const next = !prev;
            if (next) {
                dispatch(fetchHarnessThreads(true));
            }
            return next;
        });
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

    const [actionError, setActionError] = useState<string | null>(null);

    const handleArchiveThread = useCallback(async (threadId: string) => {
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
        }
    }, [dispatch, formatMessage]);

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
        }
    }, [dispatch, formatMessage]);

    if (!enabled) {
        return null;
    }

    const visibleThreads = showArchived ? archivedThreads : activeThreads;
    const archivedToggleLabel = showArchived ? formatMessage({id: 'agent_harness.sidebar.show_active', defaultMessage: 'Show active agent threads'}) : formatMessage({id: 'agent_harness.sidebar.show_archived', defaultMessage: 'Show archived agent threads'});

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
                            showArchived ? (
                                <FormattedMessage
                                    id='agent_harness.sidebar.show_active'
                                    defaultMessage='Show active agent threads'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.sidebar.show_archived'
                                    defaultMessage='Show archived agent threads'
                                />
                            )
                        }
                    >
                        <button
                            type='button'
                            className={classNames('AgentSidebarSection__headerBtn', {
                                'AgentSidebarSection__headerBtn--active': showArchived,
                            })}
                            aria-pressed={showArchived}
                            aria-label={archivedToggleLabel}
                            onClick={handleToggleArchived}
                            data-testid='agent-sidebar-archived-toggle'
                        >
                            <ArchiveOutlineIcon size={15}/>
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

            {!collapsed && (
                <div className='SidebarChannelGroup_content'>
                    {actionError && (
                        <div
                            className='AgentSidebarSection__error'
                            role='alert'
                            data-testid='agent-sidebar-action-error'
                        >
                            {actionError}
                        </div>
                    )}
                    {showArchived && (
                        <div
                            className='AgentSidebarSection__subHeader'
                            data-testid='agent-sidebar-archived-banner'
                        >
                            <FormattedMessage
                                id='agent_harness.sidebar.archived_label'
                                defaultMessage='Archived threads'
                            />
                        </div>
                    )}
                    {visibleThreads.length === 0 ? (
                        <div
                            className='AgentSidebarSection__empty'
                            data-testid='agent-sidebar-empty'
                        >
                            {showArchived ? (
                                <FormattedMessage
                                    id='agent_harness.sidebar.no_archived'
                                    defaultMessage='No archived agent threads'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.sidebar.no_threads'
                                    defaultMessage='No agent threads yet'
                                />
                            )}
                        </div>
                    ) : (
                        <ul className='NavGroupContent AgentSidebarSection__list'>
                            {visibleThreads.map((thread) => {
                                const isSelected = activeRouteThreadId ?
                                    activeRouteThreadId === thread.id :
                                    Boolean(selectedPostId && selectedPostId === thread.root_post_id);
                                return (
                                    <AgentSidebarThreadRow
                                        key={thread.id}
                                        thread={thread}
                                        isSelected={isSelected}
                                        busy={Boolean(busyThreads[thread.id])}
                                        onOpen={handleOpenThread}
                                        onArchive={handleArchiveThread}
                                        onUnarchive={handleUnarchiveThread}
                                    />
                                );
                            })}
                        </ul>
                    )}
                </div>
            )}
        </div>
    );
};

export default AgentThreadsSidebarSection;
