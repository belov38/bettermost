// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useEffect, useState} from 'react';
import {FormattedMessage} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {Link, Redirect, useHistory, useParams} from 'react-router-dom';

import {AlertCircleOutlineIcon, ArrowLeftIcon} from '@mattermost/compass-icons/components';

import {
    fetchHarnessRunDetail,
    getAgentSchedulesRoute,
    getAgentThreadRoute,
} from 'actions/agent_harness';
import {isAgentHarnessEnabled} from 'selectors/views/agent_harness';

import './agent_schedules_view.scss';

const AgentRunRedirect: React.FC = () => {
    const dispatch = useDispatch();
    const history = useHistory();
    const {team, runId} = useParams<{team: string; runId: string}>();
    const harnessEnabled = useSelector(isAgentHarnessEnabled);
    const [unavailable, setUnavailable] = useState(false);

    useEffect(() => {
        if (!harnessEnabled || !team || !runId) {
            return undefined;
        }
        let cancelled = false;
        setUnavailable(false);

        (async () => {
            const res = await dispatch(fetchHarnessRunDetail(runId));
            if (cancelled) {
                return;
            }
            const threadId = res?.data?.run?.agent_thread_id;
            if (threadId) {
                history.replace(getAgentThreadRoute(team, threadId));
            } else {
                setUnavailable(true);
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [dispatch, harnessEnabled, history, runId, team]);

    if (!harnessEnabled) {
        return <Redirect to={team ? `/${team}` : '/'}/>;
    }

    const schedulesUrl = team ? getAgentSchedulesRoute(team) : '/';

    return (
        <div
            className='AgentSchedulesView'
            data-testid='agent-run-redirect'
        >
            <div className='AgentSchedulesView__scrollBody'>
                <div className='AgentSchedulesView__content'>
                    {unavailable ? (
                        <div
                            className='AgentSchedulesPanel__empty'
                            role='alert'
                            data-testid='agent-run-unavailable'
                        >
                            <div className='AgentSchedulesPanel__emptyHeader'>
                                <AlertCircleOutlineIcon size={24}/>
                                <h4>
                                    <FormattedMessage
                                        id='agent_harness.schedules.run_unavailable_title'
                                        defaultMessage='Run thread unavailable'
                                    />
                                </h4>
                                <p>
                                    <FormattedMessage
                                        id='agent_harness.schedules.run_unavailable_desc'
                                        defaultMessage='The thread for this scheduled run could not be found or is no longer accessible.'
                                    />
                                </p>
                            </div>
                            <Link
                                to={schedulesUrl}
                                className='btn btn-primary btn-sm'
                                data-testid='agent-run-back-to-schedules'
                            >
                                <ArrowLeftIcon size={14}/>
                                {' '}
                                <FormattedMessage
                                    id='agent_harness.schedules.back_to_schedules'
                                    defaultMessage='Back to Schedules'
                                />
                            </Link>
                        </div>
                    ) : (
                        <div
                            className='AgentSchedulesPanel__loading'
                            data-testid='agent-run-redirect-loading'
                        >
                            <FormattedMessage
                                id='agent_harness.schedules.opening_run_thread'
                                defaultMessage='Opening run thread…'
                            />
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default AgentRunRedirect;
