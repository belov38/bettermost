// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {Link} from 'react-router-dom';

import type {
    AdminUserHarnessAccessEntry,
    AgentHarnessAccessMode,
    AgentHarnessUserAccessOverride,
} from '@mattermost/types/agent_harness';
import type {AdminConfig} from '@mattermost/types/config';

import {Client4} from 'mattermost-redux/client';

import {resolveAgentHarnessAccess} from 'selectors/views/agent_harness';

import './ai_agents_user_access.scss';

type FilterTab = 'all' | 'enabled' | 'disabled';

export type Props = {
    config?: Partial<AdminConfig>;
    disabled?: boolean;
};

const PAGE_SIZE = 50;

function formatDisplayName(entry: AdminUserHarnessAccessEntry): string {
    const full = `${entry.first_name || ''} ${entry.last_name || ''}`.trim();
    if (full) {
        return full;
    }
    return entry.nickname || entry.username;
}

const AiAgentsUserAccess: React.FC<Props> = ({config, disabled}) => {
    const {formatMessage} = useIntl();

    const serverEnabled = Boolean(config?.HarnessSettings?.Enable);
    const accessMode: AgentHarnessAccessMode = config?.HarnessSettings?.AccessMode === 'allowlist' ? 'allowlist' : 'all';

    const [entries, setEntries] = useState<AdminUserHarnessAccessEntry[]>([]);
    const [searchTerm, setSearchTerm] = useState('');
    const [filterTab, setFilterTab] = useState<FilterTab>('all');
    const [page, setPage] = useState(0);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [savingByUserId, setSavingByUserId] = useState<Record<string, boolean>>({});
    const [error, setError] = useState<string | null>(null);
    const requestSeqRef = useRef(0);
    const activeQueryRef = useRef({searchTerm, filterTab});
    activeQueryRef.current = {searchTerm, filterTab};

    const loadUsersPage = useCallback(async (
        term: string,
        filter: FilterTab,
        targetPage: number,
        append: boolean,
        perPageOverride?: number,
    ) => {
        const seq = ++requestSeqRef.current;
        if (append) {
            setLoadingMore(true);
        } else {
            setLoading(true);
        }
        setError(null);
        try {
            const effectivePerPage = perPageOverride ?? PAGE_SIZE;
            const resp = await Client4.getAdminUsersHarnessAccess({
                filter,
                search: term.trim() || undefined,
                page: targetPage,
                perPage: effectivePerPage,
            });
            if (seq !== requestSeqRef.current) {
                return;
            }
            const nextUsers = resp.users || [];
            setEntries((prev) => {
                if (!append) {
                    return nextUsers;
                }
                const seen = new Set(prev.map((item) => item.user_id));
                return [...prev, ...nextUsers.filter((item) => !seen.has(item.user_id))];
            });
            setPage(targetPage);
            setHasMore(Boolean(resp.has_more));
        } catch (err: any) {
            if (seq !== requestSeqRef.current) {
                return;
            }
            setError(err?.message || formatMessage({
                id: 'admin.ai_agents.user_access.load_error',
                defaultMessage: 'Unable to load users.',
            }));
        } finally {
            if (seq === requestSeqRef.current) {
                setLoading(false);
                setLoadingMore(false);
            }
        }
    }, [formatMessage]);

    useEffect(() => {
        const timer = window.setTimeout(() => {
            loadUsersPage(searchTerm, filterTab, 0, false);
        }, searchTerm.trim() ? 250 : 0);
        return () => window.clearTimeout(timer);
    }, [searchTerm, filterTab, loadUsersPage]);

    const handleLoadMore = useCallback(() => {
        if (loading || loadingMore || !hasMore) {
            return;
        }
        loadUsersPage(searchTerm, filterTab, page + 1, true);
    }, [filterTab, hasMore, loadUsersPage, loading, loadingMore, page, searchTerm]);

    const handleAccessChange = useCallback(async (entry: AdminUserHarnessAccessEntry, nextAccess: AgentHarnessUserAccessOverride) => {
        setSavingByUserId((prev) => ({...prev, [entry.user_id]: true}));
        setError(null);
        try {
            const resp = await Client4.setAdminUserHarnessAccess(entry.user_id, nextAccess);
            const {searchTerm: curSearch, filterTab: curFilter} = activeQueryRef.current;
            if (curFilter !== filterTab || curSearch !== searchTerm) {
                // Admin switched tabs or search while saving: refresh the currently selected query.
                await loadUsersPage(curSearch, curFilter, 0, false, PAGE_SIZE);
                return;
            }
            if (curFilter !== 'all' && resp.access !== curFilter) {
                // Re-fetch from page 0 so remaining filtered rows shift cleanly without skipping unseen items.
                await loadUsersPage(curSearch, curFilter, 0, false, PAGE_SIZE);
                return;
            }
            setEntries((prev) => prev.map((item) => (
                item.user_id === entry.user_id ?
                    {...item, access: resp.access, effective_enabled: resp.effective_enabled} :
                    item
            )));
        } catch (err: any) {
            setError(err?.message || formatMessage({
                id: 'admin.ai_agents.user_access.save_error',
                defaultMessage: 'Unable to update AI Agents access for this user.',
            }));
        } finally {
            setSavingByUserId((prev) => {
                const next = {...prev};
                delete next[entry.user_id];
                return next;
            });
        }
    }, [filterTab, formatMessage, loadUsersPage, searchTerm]);

    const inheritOptionLabel = accessMode === 'allowlist' ?
        formatMessage({
            id: 'admin.ai_agents.user_access.option.inherit_disabled',
            defaultMessage: 'Server default (Disabled)',
        }) :
        formatMessage({
            id: 'admin.ai_agents.user_access.option.inherit_enabled',
            defaultMessage: 'Server default (Enabled)',
        });

    return (
        <div
            className='AiAgentsUserAccess'
            data-testid='ai-agents-user-access'
        >
            <div className='AiAgentsUserAccess__policyBanner'>
                {!serverEnabled && (
                    <FormattedMessage
                        id='admin.ai_agents.user_access.banner.server_disabled'
                        defaultMessage='AI Agents is currently disabled server-wide. You can pre-configure user overrides now; they take effect once AI Agents is enabled and saved above.'
                    />
                )}
                {serverEnabled && accessMode === 'all' && (
                    <FormattedMessage
                        id='admin.ai_agents.user_access.banner.mode_all'
                        defaultMessage='Active server policy: all active users can use AI Agents unless explicitly disabled below. Changes to individual users apply immediately.'
                    />
                )}
                {serverEnabled && accessMode === 'allowlist' && (
                    <FormattedMessage
                        id='admin.ai_agents.user_access.banner.mode_allowlist'
                        defaultMessage='Active server policy: allowlist mode. Only users explicitly set to Enabled below can use AI Agents. Changes to individual users apply immediately.'
                    />
                )}
            </div>

            <div className='AiAgentsUserAccess__toolbar'>
                <input
                    type='text'
                    className='form-control AiAgentsUserAccess__search'
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder={formatMessage({
                        id: 'admin.ai_agents.user_access.search_placeholder',
                        defaultMessage: 'Search users by username, name, or email...',
                    })}
                    aria-label={formatMessage({
                        id: 'admin.ai_agents.user_access.search_aria',
                        defaultMessage: 'Search users',
                    })}
                />
                <div
                    className='AiAgentsUserAccess__filters'
                    role='tablist'
                >
                    <button
                        type='button'
                        role='tab'
                        aria-selected={filterTab === 'all'}
                        className={`AiAgentsUserAccess__filterBtn ${filterTab === 'all' ? 'is-active' : ''}`}
                        onClick={() => setFilterTab('all')}
                    >
                        <FormattedMessage
                            id='admin.ai_agents.user_access.filter.all'
                            defaultMessage='All'
                        />
                    </button>
                    <button
                        type='button'
                        role='tab'
                        aria-selected={filterTab === 'enabled'}
                        className={`AiAgentsUserAccess__filterBtn ${filterTab === 'enabled' ? 'is-active' : ''}`}
                        onClick={() => setFilterTab('enabled')}
                    >
                        <FormattedMessage
                            id='admin.ai_agents.user_access.filter.enabled'
                            defaultMessage='Explicitly enabled'
                        />
                    </button>
                    <button
                        type='button'
                        role='tab'
                        aria-selected={filterTab === 'disabled'}
                        className={`AiAgentsUserAccess__filterBtn ${filterTab === 'disabled' ? 'is-active' : ''}`}
                        onClick={() => setFilterTab('disabled')}
                    >
                        <FormattedMessage
                            id='admin.ai_agents.user_access.filter.disabled'
                            defaultMessage='Explicitly disabled'
                        />
                    </button>
                </div>
            </div>

            {error && (
                <div
                    className='alert alert-danger AiAgentsUserAccess__error'
                    role='alert'
                >
                    {error}
                </div>
            )}

            <div className='AiAgentsUserAccess__list'>
                {loading && (
                    <div className='AiAgentsUserAccess__empty'>
                        <FormattedMessage
                            id='admin.ai_agents.user_access.loading'
                            defaultMessage='Loading users...'
                        />
                    </div>
                )}

                {!loading && entries.length === 0 && (
                    <div className='AiAgentsUserAccess__empty'>
                        <FormattedMessage
                            id='admin.ai_agents.user_access.empty'
                            defaultMessage='No matching users found.'
                        />
                    </div>
                )}

                {!loading && entries.map((entry) => {
                    const effectiveEnabled = resolveAgentHarnessAccess(serverEnabled, accessMode, entry.access);
                    const isSaving = Boolean(savingByUserId[entry.user_id]);

                    return (
                        <div
                            key={entry.user_id}
                            className='AiAgentsUserAccess__row'
                            data-testid={`ai-agents-user-row-${entry.user_id}`}
                        >
                            <div className='AiAgentsUserAccess__userInfo'>
                                <Link
                                    to={`/admin_console/user_management/user/${entry.user_id}`}
                                    className='AiAgentsUserAccess__userName'
                                >
                                    {formatDisplayName(entry)}
                                </Link>
                                <span className='AiAgentsUserAccess__userMeta'>
                                    {`@${entry.username}`}
                                    {entry.email ? ` · ${entry.email}` : ''}
                                </span>
                            </div>

                            <div className='AiAgentsUserAccess__controls'>
                                <span
                                    className={`AiAgentsUserAccess__badge ${effectiveEnabled ? 'is-enabled' : 'is-disabled'}`}
                                    data-testid={`ai-agents-user-effective-${entry.user_id}`}
                                >
                                    {effectiveEnabled ? (
                                        <FormattedMessage
                                            id='admin.ai_agents.user_access.status.enabled'
                                            defaultMessage='Enabled'
                                        />
                                    ) : (
                                        <FormattedMessage
                                            id='admin.ai_agents.user_access.status.disabled'
                                            defaultMessage='Disabled'
                                        />
                                    )}
                                </span>

                                <select
                                    className='form-control AiAgentsUserAccess__select'
                                    value={entry.access}
                                    disabled={Boolean(disabled) || isSaving}
                                    aria-label={formatMessage({
                                        id: 'admin.ai_agents.user_access.select_aria',
                                        defaultMessage: 'AI Agents access for {username}',
                                    }, {username: entry.username})}
                                    onChange={(e) => handleAccessChange(entry, e.target.value as AgentHarnessUserAccessOverride)}
                                >
                                    <option value='inherit'>{inheritOptionLabel}</option>
                                    <option value='enabled'>
                                        {formatMessage({
                                            id: 'admin.ai_agents.user_access.option.enabled',
                                            defaultMessage: 'Enabled',
                                        })}
                                    </option>
                                    <option value='disabled'>
                                        {formatMessage({
                                            id: 'admin.ai_agents.user_access.option.disabled',
                                            defaultMessage: 'Disabled',
                                        })}
                                    </option>
                                </select>
                            </div>
                        </div>
                    );
                })}

                {!loading && hasMore && (
                    <div className='AiAgentsUserAccess__loadMore'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-sm'
                            disabled={loadingMore}
                            onClick={handleLoadMore}
                        >
                            {loadingMore ? (
                                <FormattedMessage
                                    id='admin.ai_agents.user_access.loading_more'
                                    defaultMessage='Loading...'
                                />
                            ) : (
                                <FormattedMessage
                                    id='admin.ai_agents.user_access.load_more'
                                    defaultMessage='Load more users'
                                />
                            )}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};

export default AiAgentsUserAccess;
