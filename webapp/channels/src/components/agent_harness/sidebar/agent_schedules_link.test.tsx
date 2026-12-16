// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {MemoryRouter, Route} from 'react-router-dom';

import type {AgentSchedule} from '@mattermost/types/agent_harness';

import * as scheduleApi from 'components/agent_harness/automations/schedule_api';

import {act, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

import AgentSchedulesLink from './agent_schedules_link';

function makeSchedule(overrides: Partial<AgentSchedule> = {}): AgentSchedule {
    return {
        id: 'sched_1',
        user_id: 'u1',
        bot_user_id: 'bot_1',
        channel_id: '',
        title: 'Daily digest',
        prompt: 'Summarize updates',
        cron_expr: '0 9 * * *',
        interval_seconds: 0,
        next_run_at: 1770022800000,
        last_run_at: 1769936400000,
        last_run_id: 'run_1',
        last_error: '',
        driver: 'claude',
        model: 'claude-sonnet-4-5',
        cwd: '',
        runtime_mode: 'full-access',
        enabled: true,
        create_at: 1769000000000,
        update_at: 1769936400000,
        delete_at: 0,
        ...overrides,
    };
}

describe('components/agent_harness/sidebar/AgentSchedulesLink', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('renders nothing and makes zero API calls when EnableAgentHarness is false', () => {
        const listSpy = jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);
        const {container} = renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/channels/town-square']}>
                <Route path='/:team'>
                    <AgentSchedulesLink/>
                </Route>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'false'}},
                    users: {currentUserId: 'u1', profiles: {}},
                },
            },
        );

        expect(container).toBeEmptyDOMElement();
        expect(listSpy).not.toHaveBeenCalled();
    });

    test('renders Schedules link at 0 with no count badge and points to /:team/agents/schedules', async () => {
        const listSpy = jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);

        const {store} = renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/channels/town-square']}>
                <Route path='/:team'>
                    <AgentSchedulesLink/>
                </Route>
            </MemoryRouter>,
            {
                views: {lhs: {isOpen: true}},
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'u1', profiles: {}},
                },
            },
        );

        const link = screen.getByTestId('agent-sidebar-schedules-link');
        expect(link).toHaveAttribute('href', '/bettermost/agents/schedules');
        expect(link).toHaveAttribute('aria-label', 'Schedules');
        expect(store.getState().views.lhs.isOpen).toBe(true);
        await userEvent.click(link);
        expect(store.getState().views.lhs.isOpen).toBe(false);

        await waitFor(() => {
            expect(listSpy).toHaveBeenCalledTimes(1);
        });
        expect(screen.queryByTestId('agent-sidebar-schedules-count')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-sidebar-schedules-attention-dot')).not.toBeInTheDocument();
    });

    test('shows total count including paused schedules and amber dot only for enabled schedules with last_error', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([
            makeSchedule({id: 's_active', title: 'Active job', enabled: true, last_error: ''}),
            makeSchedule({id: 's_paused_err', title: 'Paused error job', enabled: false, last_error: 'old error'}),
        ]);

        const {store} = renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/channels/town-square']}>
                <Route path='/:team'>
                    <AgentSchedulesLink/>
                </Route>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'u1', profiles: {}},
                },
            },
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-sidebar-schedules-count')).toHaveTextContent('2');
        });
        expect(screen.queryByTestId('agent-sidebar-schedules-attention-dot')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-sidebar-schedules-link')).toHaveAttribute('aria-label', '2 schedules');

        // Upsert an enabled schedule with last_error -> amber dot + accessible attention description appear
        act(() => {
            store.dispatch({
                type: 'AGENT_HARNESS_SCHEDULE_UPSERTED',
                data: {
                    userId: 'u1',
                    schedule: makeSchedule({id: 's_enabled_err', title: 'Broken job', enabled: true, last_error: 'runner offline'}),
                },
            });
        });

        await waitFor(() => {
            expect(screen.getByTestId('agent-sidebar-schedules-count')).toHaveTextContent('3');
            expect(screen.getByTestId('agent-sidebar-schedules-attention-dot')).toBeInTheDocument();
        });
        expect(screen.getByTestId('agent-sidebar-schedules-link')).toHaveAttribute(
            'aria-label',
            '3 schedules, 1 needs attention',
        );
    });
});
