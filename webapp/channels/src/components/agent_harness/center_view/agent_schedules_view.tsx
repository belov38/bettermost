// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {Redirect, useParams} from 'react-router-dom';

import {ClockOutlineIcon, PlusIcon, RefreshIcon} from '@mattermost/compass-icons/components';

import {
    fetchAgentSchedules,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
} from 'actions/agent_harness';
import {selectLhsItem} from 'actions/views/lhs';
import {
    areAgentSchedulesLoading,
    getAgentSchedulesSummary,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import AgentSchedulesPanel from 'components/agent_harness/automations/agent_schedules_panel';

import {LhsItemType, LhsPage} from 'types/store/lhs';

import './agent_schedules_view.scss';

const AgentSchedulesView: React.FC = () => {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const {team} = useParams<{team: string}>();

    const harnessEnabled = useSelector(isAgentHarnessEnabled);
    const summary = useSelector(getAgentSchedulesSummary);
    const loading = useSelector(areAgentSchedulesLoading);
    const [createNonce, setCreateNonce] = useState(0);

    useEffect(() => {
        if (!harnessEnabled) {
            return;
        }
        dispatch(selectLhsItem(LhsItemType.Page, LhsPage.AgentSchedules));
        dispatch(fetchHarnessEnvironment());
        dispatch(fetchHarnessProviders());
        dispatch(fetchAgentSchedules());
    }, [dispatch, harnessEnabled]);

    const handleRefresh = useCallback(() => {
        dispatch(fetchAgentSchedules({force: true}));
    }, [dispatch]);

    const handleCreateClick = useCallback(() => {
        setCreateNonce((n) => n + 1);
    }, []);

    if (!harnessEnabled) {
        return <Redirect to={team ? `/${team}` : '/'}/>;
    }

    return (
        <div
            className='AgentSchedulesView'
            data-testid='agent-schedules-view'
        >
            <header className='AgentSchedulesView__header'>
                <div className='AgentSchedulesView__titleGroup'>
                    <span className='AgentSchedulesView__titleIcon'>
                        <ClockOutlineIcon size={20}/>
                    </span>
                    <div className='AgentSchedulesView__titleText'>
                        <h1 className='AgentSchedulesView__title'>
                            <FormattedMessage
                                id='agent_harness.schedules.page_title'
                                defaultMessage='Schedules'
                            />
                        </h1>
                        <p className='AgentSchedulesView__subtitle'>
                            {summary.loaded && summary.total > 0 ? (
                                <FormattedMessage
                                    id='agent_harness.schedules.page_summary'
                                    defaultMessage='{total, plural, =1 {1 schedule} other {{total} schedules}} · {active} active'
                                    values={{
                                        total: summary.total,
                                        active: summary.active,
                                    }}
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.schedules.intro'
                                    defaultMessage='Run recurring tasks automatically on a schedule in your workspace.'
                                />
                            )}
                        </p>
                    </div>
                </div>
                <div className='AgentSchedulesView__actions'>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-sm'
                        onClick={handleRefresh}
                        disabled={loading}
                        aria-label={formatMessage({
                            id: 'agent_harness.schedules.refresh',
                            defaultMessage: 'Refresh schedules',
                        })}
                        data-testid='agent-schedules-page-refresh-btn'
                    >
                        <RefreshIcon size={15}/>
                    </button>
                    <button
                        type='button'
                        className='btn btn-primary btn-sm'
                        onClick={handleCreateClick}
                        data-testid='agent-schedules-page-create-btn'
                    >
                        <PlusIcon size={15}/>
                        <FormattedMessage
                            id='agent_harness.schedules.new_schedule'
                            defaultMessage='New schedule'
                        />
                    </button>
                </div>
            </header>

            <div className='AgentSchedulesView__scrollBody'>
                <div className='AgentSchedulesView__content'>
                    <AgentSchedulesPanel
                        externalCreateNonce={createNonce}
                        hideToolbar={true}
                        skipInitialFetch={true}
                    />
                </div>
            </div>
        </div>
    );
};

export default AgentSchedulesView;
