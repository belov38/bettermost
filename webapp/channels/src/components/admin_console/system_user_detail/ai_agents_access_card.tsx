// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useState} from 'react';
import {FormattedMessage, defineMessage, useIntl} from 'react-intl';
import {useDispatch} from 'react-redux';
import {Link} from 'react-router-dom';

import type {
    AdminUserHarnessAccessResponse,
    AgentHarnessAccessMode,
    AgentHarnessUserAccessOverride,
} from '@mattermost/types/agent_harness';
import type {UserProfile} from '@mattermost/types/users';

import {UserTypes} from 'mattermost-redux/action_types';
import {Client4} from 'mattermost-redux/client';

import {
    AGENT_HARNESS_USER_ACCESS_PROP_KEY,
    getUserAgentHarnessAccessOverride,
    resolveAgentHarnessAccess,
} from 'selectors/views/agent_harness';

import AdminPanel from 'components/widgets/admin_console/admin_panel';

import './ai_agents_access_card.scss';

export type Props = {
    user: UserProfile;
    disabled?: boolean;
    onUserPropsUpdated?: (nextProps: Record<string, string>) => void;
};

const AiAgentsAccessCard: React.FC<Props> = ({user, disabled, onUserPropsUpdated}) => {
    const {formatMessage} = useIntl();
    const dispatch = useDispatch();

    const [accessState, setAccessState] = useState<AdminUserHarnessAccessResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [savedFeedback, setSavedFeedback] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError(null);
        setSavedFeedback(false);

        Client4.getAdminUserHarnessAccess(user.id).
            then((resp) => {
                if (!cancelled) {
                    setAccessState(resp);
                }
            }).
            catch((err: any) => {
                if (!cancelled) {
                    setError(err?.message || formatMessage({
                        id: 'admin.userManagement.userDetail.aiAgents.loadError',
                        defaultMessage: 'Unable to load AI Agents access settings for this user.',
                    }));
                }
            }).
            finally(() => {
                if (!cancelled) {
                    setLoading(false);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [user.id, formatMessage]);

    const handleChange = useCallback(async (nextAccess: AgentHarnessUserAccessOverride) => {
        setSaving(true);
        setError(null);
        setSavedFeedback(false);
        try {
            const resp = await Client4.setAdminUserHarnessAccess(user.id, nextAccess);
            setAccessState(resp);
            setSavedFeedback(true);

            const nextProps: Record<string, string> = {...(user.props || {})};
            if (resp.access === 'inherit') {
                delete nextProps[AGENT_HARNESS_USER_ACCESS_PROP_KEY];
            } else {
                nextProps[AGENT_HARNESS_USER_ACCESS_PROP_KEY] = resp.access;
            }
            onUserPropsUpdated?.(nextProps);
            dispatch({
                type: UserTypes.RECEIVED_PROFILE,
                data: {
                    ...user,
                    props: nextProps,
                },
            });
        } catch (err: any) {
            setError(err?.message || formatMessage({
                id: 'admin.userManagement.userDetail.aiAgents.saveError',
                defaultMessage: 'Unable to update AI Agents access for this user.',
            }));
        } finally {
            setSaving(false);
        }
    }, [dispatch, formatMessage, onUserPropsUpdated, user]);

    const currentOverride: AgentHarnessUserAccessOverride = accessState?.access ?? getUserAgentHarnessAccessOverride(user);
    const accessMode: AgentHarnessAccessMode = accessState?.access_mode ?? 'all';
    const serverEnabled = accessState?.server_enabled ?? false;
    const effectiveEnabled = accessState ?
        accessState.effective_enabled :
        resolveAgentHarnessAccess(serverEnabled, accessMode, currentOverride);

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
        <AdminPanel
            id='aiAgentsAccessPanel'
            title={defineMessage({
                id: 'admin.userManagement.userDetail.aiAgentsTitle',
                defaultMessage: 'AI Agents Access',
            })}
            subtitle={defineMessage({
                id: 'admin.userManagement.userDetail.aiAgentsSubtitle',
                defaultMessage: 'Control whether this user can access Bettermost AI Agents.',
            })}
        >
            <div
                className='AiAgentsAccessCard'
                data-testid='user-detail-ai-agents-card'
            >
                <div className='AiAgentsAccessCard__row'>
                    <div className='AiAgentsAccessCard__meta'>
                        <div className='AiAgentsAccessCard__statusLine'>
                            <span className='AiAgentsAccessCard__statusLabel'>
                                <FormattedMessage
                                    id='admin.userManagement.userDetail.aiAgents.effectiveLabel'
                                    defaultMessage='Effective access:'
                                />
                            </span>
                            <span
                                className={`AiAgentsAccessCard__badge ${effectiveEnabled ? 'is-enabled' : 'is-disabled'}`}
                                data-testid='user-detail-ai-agents-effective'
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
                        </div>
                        <p className='AiAgentsAccessCard__policyNote'>
                            {!serverEnabled && !loading && (
                                <FormattedMessage
                                    id='admin.userManagement.userDetail.aiAgents.serverDisabledNote'
                                    defaultMessage='AI Agents are disabled on this server. Configure the global policy in <link>AI Agents settings</link>.'
                                    values={{
                                        link: (chunks: React.ReactNode) => (
                                            <Link to='/admin_console/ai_agents/configuration'>{chunks}</Link>
                                        ),
                                    }}
                                />
                            )}
                            {serverEnabled && accessMode === 'all' && (
                                <FormattedMessage
                                    id='admin.userManagement.userDetail.aiAgents.modeAllNote'
                                    defaultMessage='Server policy: All users enabled by default. Manage global policy in <link>AI Agents settings</link>.'
                                    values={{
                                        link: (chunks: React.ReactNode) => (
                                            <Link to='/admin_console/ai_agents/configuration'>{chunks}</Link>
                                        ),
                                    }}
                                />
                            )}
                            {serverEnabled && accessMode === 'allowlist' && (
                                <FormattedMessage
                                    id='admin.userManagement.userDetail.aiAgents.modeAllowlistNote'
                                    defaultMessage='Server policy: Selected users only (allowlist). Manage global policy in <link>AI Agents settings</link>.'
                                    values={{
                                        link: (chunks: React.ReactNode) => (
                                            <Link to='/admin_console/ai_agents/configuration'>{chunks}</Link>
                                        ),
                                    }}
                                />
                            )}
                        </p>
                    </div>

                    <div className='AiAgentsAccessCard__control'>
                        <select
                            className='form-control AiAgentsAccessCard__select'
                            value={currentOverride}
                            disabled={Boolean(disabled) || loading || saving}
                            aria-label={formatMessage({
                                id: 'admin.userManagement.userDetail.aiAgents.selectAria',
                                defaultMessage: 'AI Agents access override',
                            })}
                            onChange={(e) => handleChange(e.target.value as AgentHarnessUserAccessOverride)}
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
                        {savedFeedback && !saving && (
                            <span className='AiAgentsAccessCard__saved'>
                                <FormattedMessage
                                    id='admin.userManagement.userDetail.aiAgents.saved'
                                    defaultMessage='Saved'
                                />
                            </span>
                        )}
                    </div>
                </div>

                {error && (
                    <div
                        className='alert alert-danger AiAgentsAccessCard__error'
                        role='alert'
                    >
                        {error}
                    </div>
                )}
            </div>
        </AdminPanel>
    );
};

export default AiAgentsAccessCard;
