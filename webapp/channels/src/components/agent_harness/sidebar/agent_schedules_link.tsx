// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {memo, useCallback, useEffect} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {NavLink, useRouteMatch} from 'react-router-dom';

import {ClockOutlineIcon} from '@mattermost/compass-icons/components';

import {fetchAgentSchedules} from 'actions/agent_harness';
import {close as closeLhs} from 'actions/views/lhs';
import {getAgentSchedulesSummary, isAgentHarnessEnabled} from 'selectors/views/agent_harness';

import './agent_schedules_link.scss';

function AgentSchedulesLink() {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const harnessEnabled = useSelector(isAgentHarnessEnabled);
    const summary = useSelector(getAgentSchedulesSummary);

    const {url} = useRouteMatch();
    const isSchedulesRoute = useRouteMatch('/:team/agents/schedules');
    const isRunRedirectRoute = useRouteMatch('/:team/agents/runs/:runId');
    const isActiveMatch = Boolean(isSchedulesRoute || isRunRedirectRoute);

    const isNavLinkActive = useCallback(() => isActiveMatch, [isActiveMatch]);

    useEffect(() => {
        if (!harnessEnabled) {
            return undefined;
        }
        dispatch(fetchAgentSchedules());

        if (typeof window === 'undefined') {
            return undefined;
        }
        const handleFocus = () => {
            dispatch(fetchAgentSchedules());
        };
        window.addEventListener('focus', handleFocus);
        return () => window.removeEventListener('focus', handleFocus);
    }, [dispatch, harnessEnabled]);

    if (!harnessEnabled) {
        return null;
    }

    const showCount = summary.loaded && summary.total > 0;
    const hasNeedsAttention = summary.loaded && summary.needsAttentionCount > 0;

    let ariaLabel: string;
    if (hasNeedsAttention) {
        ariaLabel = formatMessage(
            {
                id: 'agent_harness.sidebar.schedules_aria_attention',
                defaultMessage: '{total, plural, =1 {1 schedule} other {{total} schedules}}, {attention} needs attention',
            },
            {
                total: summary.total,
                attention: summary.needsAttentionCount,
            },
        );
    } else if (showCount) {
        ariaLabel = formatMessage(
            {
                id: 'agent_harness.sidebar.schedules_aria_count',
                defaultMessage: '{total, plural, =1 {1 schedule} other {{total} schedules}}',
            },
            {total: summary.total},
        );
    } else {
        ariaLabel = formatMessage({
            id: 'agent_harness.sidebar.schedules_aria',
            defaultMessage: 'Schedules',
        });
    }

    return (
        <ul className='SidebarAgentSchedules NavGroupContent nav nav-pills__container'>
            <li
                className={classNames('SidebarChannel', {active: isActiveMatch})}
                tabIndex={-1}
                id='sidebar-agent-schedules-button'
            >
                <NavLink
                    to={`${url}/agents/schedules`}
                    id='sidebarItem_agent_schedules'
                    activeClassName='active'
                    draggable='false'
                    className='SidebarLink sidebar-item'
                    tabIndex={0}
                    isActive={isNavLinkActive}
                    onClick={() => dispatch(closeLhs())}
                    aria-label={ariaLabel}
                    data-testid='agent-sidebar-schedules-link'
                >
                    <ClockOutlineIcon
                        size={18}
                        className='icon SidebarAgentSchedules__icon'
                    />
                    <div className='SidebarChannelLinkLabel_wrapper'>
                        <span className='SidebarChannelLinkLabel sidebar-item__name'>
                            <FormattedMessage
                                id='agent_harness.sidebar.schedules'
                                defaultMessage='Schedules'
                            />
                        </span>
                    </div>
                    {(showCount || hasNeedsAttention) && (
                        <span className='SidebarAgentSchedules__indicators'>
                            {hasNeedsAttention && (
                                <span
                                    className='SidebarAgentSchedules__attentionDot'
                                    aria-hidden='true'
                                    data-testid='agent-sidebar-schedules-attention-dot'
                                />
                            )}
                            {showCount && (
                                <span
                                    className='SidebarAgentSchedules__count'
                                    data-testid='agent-sidebar-schedules-count'
                                >
                                    {summary.total}
                                </span>
                            )}
                        </span>
                    )}
                </NavLink>
            </li>
        </ul>
    );
}

export default memo(AgentSchedulesLink);
