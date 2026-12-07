// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {MemoryRouter, Route, Switch} from 'react-router-dom';

import {Client4} from 'mattermost-redux/client';

import {renderWithContext, screen, waitFor} from 'tests/react_testing_utils';
import {getHistory} from 'utils/browser_history';

import AgentRunRedirect from './agent_run_redirect';

describe('components/agent_harness/center_view/AgentRunRedirect', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.mocked(getHistory().replace).mockClear();
    });

    test('resolves run via getHarnessRun and replaces route to /:team/agents/:threadId', async () => {
        const getRunSpy = jest.spyOn(Client4, 'getHarnessRun').mockResolvedValue({
            run: {
                id: 'run_42',
                agent_thread_id: 'th_target_99',
                driver_kind: 'claude',
                status: 'completed',
                started_at: 1000,
                completed_at: 2000,
                create_at: 1000,
            },
            items: [],
            requests: [],
        });

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/runs/run_42']}>
                <Route path='/:team/agents/runs/:runId'>
                    <AgentRunRedirect/>
                </Route>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                },
            },
        );

        await waitFor(() => {
            expect(getRunSpy).toHaveBeenCalledWith('run_42');
            expect(getHistory().replace).toHaveBeenCalledWith('/bettermost/agents/th_target_99');
        });
    });

    test('shows Run thread unavailable and Back to Schedules link when run cannot be resolved', async () => {
        jest.spyOn(Client4, 'getHarnessRun').mockRejectedValue(new Error('404 not found'));

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/runs/run_missing']}>
                <Route path='/:team/agents/runs/:runId'>
                    <AgentRunRedirect/>
                </Route>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                },
            },
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-run-unavailable')).toBeInTheDocument();
        });
        expect(screen.getByText('Run thread unavailable')).toBeInTheDocument();
        expect(screen.getByTestId('agent-run-back-to-schedules')).toHaveAttribute('href', '/bettermost/agents/schedules');
    });

    test('redirects away when EnableAgentHarness is false', () => {
        const getRunSpy = jest.spyOn(Client4, 'getHarnessRun');

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/runs/run_42']}>
                <Switch>
                    <Route path='/:team/agents/runs/:runId'>
                        <AgentRunRedirect/>
                    </Route>
                    <Route path='/:team'>
                        <div data-testid='team-fallback'>{'Team root'}</div>
                    </Route>
                </Switch>
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'false'}},
                },
            },
        );

        expect(screen.getByTestId('team-fallback')).toBeInTheDocument();
        expect(getRunSpy).not.toHaveBeenCalled();
    });
});
