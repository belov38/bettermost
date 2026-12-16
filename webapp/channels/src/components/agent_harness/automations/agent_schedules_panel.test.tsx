// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {within} from '@testing-library/react';
import React from 'react';

import type {AgentProviderInstance} from '@mattermost/types/agent_harness';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

import AgentSchedulesPanel from './agent_schedules_panel';
import * as scheduleApi from './schedule_api';
import type {AgentSchedule} from './schedule_api';

describe('components/agent_harness/automations/AgentSchedulesPanel', () => {
    const eligibleClaude: AgentProviderInstance = {
        id: 'prov_claude',
        environment_id: 'env_1',
        driver_kind: 'claude',
        instance_key: 'default',
        display_name: 'Claude',
        enabled: true,
        status: 'ready',
        auth_status: 'authenticated',
        capabilities: {
            supports_steer: true,
            supports_interrupt: true,
            supports_plan_mode: true,
            supports_approvals: true,
            supports_user_input: true,
            supports_reasoning: true,
            supports_resume: true,
            supports_attachments: true,
        },
        models: [
            {id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', is_default: true},
            {id: 'claude-opus-4-1', display_name: 'Claude Opus 4.1'},
        ],
        update_at: 1700000000000,
    };

    const unauthenticatedCodex: AgentProviderInstance = {
        ...eligibleClaude,
        id: 'prov_codex',
        driver_kind: 'codex',
        display_name: 'Codex',
        auth_status: 'unauthenticated',
        models: [{id: 'gpt-5-codex', display_name: 'GPT-5 Codex', is_default: true}],
    };

    const sampleSchedules: AgentSchedule[] = [
        {
            id: 'sched_1',
            user_id: 'user_1',
            bot_user_id: 'bot_1',
            channel_id: '',
            title: 'Morning Standup Digest',
            prompt: 'Summarize recent updates and blockers',
            cron_expr: '0 9 * * 1-5',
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
        },
        {
            id: 'sched_2',
            user_id: 'user_1',
            bot_user_id: 'bot_1',
            channel_id: '',
            title: 'Inbox Triage',
            prompt: 'Check messages for urgent questions',
            cron_expr: '',
            interval_seconds: 14400,
            next_run_at: 1770030000000,
            last_run_at: 1769930000000,
            last_error: 'runner not connected',
            driver: 'claude',
            model: '',
            cwd: '',
            runtime_mode: 'approval-required',
            enabled: true,
            create_at: 1769000000000,
            update_at: 1769930000000,
            delete_at: 0,
        },
        {
            id: 'sched_3',
            user_id: 'user_1',
            bot_user_id: 'bot_1',
            channel_id: '',
            title: 'Paused Weekly Wrap-up',
            prompt: 'Write weekly wrap-up',
            cron_expr: '0 16 * * 5',
            interval_seconds: 0,
            next_run_at: 0,
            last_run_at: 0,
            last_error: '',
            cwd: '',
            runtime_mode: 'full-access',
            enabled: false,
            create_at: 1769000000000,
            update_at: 1769930000000,
            delete_at: 0,
        },
    ];

    const signedInState = {
        entities: {
            users: {
                currentUserId: 'user_1',
                profiles: {},
            },
        },
    };

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('renders empty state with 3 clickable starter templates and creates a schedule with cwd="" and no webhook/plan fields', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);
        const createSpy = jest.spyOn(scheduleApi, 'createAgentSchedule').mockResolvedValue(sampleSchedules[0]);

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude, unauthenticatedCodex]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedules-empty')).toBeInTheDocument();
        });

        expect(screen.getByTestId('agent-schedule-template-morning-digest')).toBeInTheDocument();
        expect(screen.getByTestId('agent-schedule-template-friday-wrapup')).toBeInTheDocument();
        expect(screen.getByTestId('agent-schedule-template-daily-inbox-check')).toBeInTheDocument();

        // Click starter template to pre-fill form
        await userEvent.click(screen.getByTestId('agent-schedule-template-morning-digest'));

        expect(screen.getByTestId('agent-schedule-form')).toBeInTheDocument();
        expect(screen.getByTestId('agent-schedule-title-input')).toHaveValue('Morning team digest');
        expect(screen.getByTestId('agent-schedule-cadence-preview')).toHaveTextContent('Weekdays at 09:00 UTC');

        // Only eligible providers appear in provider dropdown (unauthenticated Codex excluded)
        const providerSelect = screen.getByTestId('agent-schedule-provider-select');
        expect(providerSelect).toHaveTextContent('Claude');
        expect(providerSelect).not.toHaveTextContent('Codex');

        // Strictly NO CWD input, NO webhook input, NO plan mode option
        expect(screen.queryByText(/webhook/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/working directory|cwd|folder path/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/^plan$/i)).not.toBeInTheDocument();

        // Submit created schedule
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                title: 'Morning team digest',
                cron_expr: '0 9 * * 1-5',
                interval_seconds: 0,
                driver: 'claude',
                model: 'claude-sonnet-4-5',
                cwd: '',
                runtime_mode: 'approval-required',
                channel_id: '',
                enabled: true,
            }));
        });

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedules-list')).toBeInTheDocument();
        });
    });

    test.each(['approval-required', 'auto', 'auto-accept-edits', 'full-access'])('respects the actual %s policy in new schedules and templates', async (policy) => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);
        const create = jest.spyOn(scheduleApi, 'createAgentSchedule').mockResolvedValue(sampleSchedules[0]);
        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            {entities: {...signedInState.entities, general: {config: {AgentHarnessDefaultRuntimeMode: policy}}}},
        );
        await userEvent.click(await screen.findByTestId('agent-schedule-template-friday-wrapup'));
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));
        await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({runtime_mode: policy, channel_id: ''})));
    });

    test('requires an explicit choice if automatic access is the only supported mode', async () => {
        const automated: AgentProviderInstance = {...eligibleClaude, capabilities: {...eligibleClaude.capabilities, runtime_modes: ['full-access']}};
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);
        const create = jest.spyOn(scheduleApi, 'createAgentSchedule').mockResolvedValue(sampleSchedules[0]);
        renderWithContext(<AgentSchedulesPanel providers={[automated]}/>, signedInState);
        await userEvent.click(await screen.findByTestId('agent-schedule-template-morning-digest'));
        expect(screen.getByTestId('agent-schedule-mode-ask')).toBeDisabled();
        expect(screen.getByTestId('agent-schedule-form-submit')).toBeDisabled();
        await userEvent.click(screen.getByTestId('agent-schedule-mode-auto'));
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));
        await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({runtime_mode: 'full-access'})));
    });

    test('keeps two accounts from the same service distinct when choosing a scheduled agent', async () => {
        const second = {...eligibleClaude, id: 'agent2', display_name: 'Accounting'};
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);
        const create = jest.spyOn(scheduleApi, 'createAgentSchedule').mockResolvedValue(sampleSchedules[0]);
        renderWithContext(<AgentSchedulesPanel providers={[eligibleClaude, second]}/>, signedInState);
        await userEvent.click(await screen.findByTestId('agent-schedule-template-morning-digest'));
        await userEvent.selectOptions(screen.getByTestId('agent-schedule-provider-select'), 'Accounting');
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));
        await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({provider_instance_id: 'agent2'})));
    });

    test('warns that the task text will be posted to the selected channel under the user’s name', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([{
            ...sampleSchedules[0],
            channel_id: 'restricted',
        }]);
        renderWithContext(<AgentSchedulesPanel providers={[eligibleClaude]}/>, signedInState);
        await userEvent.click(await screen.findByTestId('agent-schedule-edit-sched_1'));
        expect(screen.getByText(/your name/)).toHaveTextContent(/title, request and answer/);
        expect(screen.getByTestId('agent-schedule-channel-select')).toHaveValue('restricted');
        await userEvent.selectOptions(screen.getByTestId('agent-schedule-channel-select'), '');
        expect(screen.queryByText(/your name/)).not.toBeInTheDocument();
    });

    test.each(['run', 'toggle', 'edit'])('checks the channel and full task before %s can share an agent request', async (action) => {
        const schedule = {...sampleSchedules[0], channel_id: 'finance', enabled: action !== 'toggle'};
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([schedule]);
        const run = jest.spyOn(scheduleApi, 'runAgentScheduleNow').mockResolvedValue({id: 'run1'} as any);
        const update = jest.spyOn(scheduleApi, 'updateAgentSchedule').mockResolvedValue({...schedule, enabled: true});
        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            {entities: {
                ...signedInState.entities,
                channels: {channels: {finance: {id: 'finance', display_name: 'Finance', type: 'P', delete_at: 0}}},
            }},
        );
        const open = async () => {
            if (action === 'edit' && screen.queryByTestId('agent-schedule-form-submit')) {
                await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));
                return;
            }
            await userEvent.click(await screen.findByTestId('agent-schedule-' + action + '-sched_1'));
            if (action === 'edit') {
                await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));
            }
        };
        await open();
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent('Finance');
        expect(dialog).toHaveTextContent(schedule.prompt);
        expect(dialog).toHaveTextContent('under your name');
        await userEvent.click(within(dialog).getByRole('button', {name: 'Cancel'}));
        expect(run).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        await open();
        const confirm = await screen.findByRole('dialog');
        await userEvent.click(within(confirm).getByRole('button', {name: action === 'run' ? 'Run and post' : 'Enable posting'}));
        if (action === 'run') {
            await waitFor(() => expect(run).toHaveBeenCalledWith(schedule.id));
        } else {
            await waitFor(() => expect(update).toHaveBeenCalledWith(schedule.id, expect.objectContaining({enabled: true})));
        }
    });

    test('renders Active, Error, and Paused schedules and supports Run now, Pause/Resume, Edit, and inline Delete', async () => {
        const listSpy = jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue(sampleSchedules);
        const runSpy = jest.spyOn(scheduleApi, 'runAgentScheduleNow').mockResolvedValue({
            id: 'run_new',
            agent_thread_id: 'thread_1',
            driver_kind: 'claude',
            status: 'running',
            started_at: 1770000000000,
            completed_at: 0,
            create_at: 1770000000000,
        });
        const updateSpy = jest.spyOn(scheduleApi, 'updateAgentSchedule').mockResolvedValue({
            ...sampleSchedules[0],
            enabled: false,
            next_run_at: 0,
        });
        const deleteSpy = jest.spyOn(scheduleApi, 'deleteAgentSchedule').mockResolvedValue(undefined);

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedule-card-sched_1')).toBeInTheDocument();
        });

        // Verify human-readable cadences, status badges, and last error banner
        expect(screen.getByTestId('agent-schedule-cadence-sched_1')).toHaveTextContent('Weekdays at 09:00');
        expect(screen.getByTestId('agent-schedule-status-sched_1')).toHaveTextContent('Active');

        expect(screen.getByTestId('agent-schedule-cadence-sched_2')).toHaveTextContent('Every 4 hours');
        expect(screen.getByTestId('agent-schedule-status-sched_2')).toHaveTextContent('Needs attention');
        expect(screen.getByTestId('agent-schedule-last-error-sched_2')).toHaveTextContent('runner not connected');

        expect(screen.getByTestId('agent-schedule-cadence-sched_3')).toHaveTextContent('Every Friday at 16:00');
        expect(screen.getByTestId('agent-schedule-status-sched_3')).toHaveTextContent('Paused');

        // Run now
        await userEvent.click(screen.getByTestId('agent-schedule-run-sched_1'));
        await waitFor(() => {
            expect(runSpy).toHaveBeenCalledWith('sched_1');
            expect(listSpy).toHaveBeenCalledTimes(2);
        });

        // Pause
        await userEvent.click(screen.getByTestId('agent-schedule-toggle-sched_1'));
        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('sched_1', {enabled: false});
            expect(screen.getByTestId('agent-schedule-status-sched_1')).toHaveTextContent('Paused');
        });

        // Inline delete confirm (cancel first, then confirm)
        await userEvent.click(screen.getByTestId('agent-schedule-delete-sched_2'));
        expect(screen.getByTestId('agent-schedule-confirm-delete-sched_2')).toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-schedule-confirm-cancel-sched_2'));
        expect(screen.queryByTestId('agent-schedule-confirm-delete-sched_2')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-schedule-delete-sched_2'));
        await userEvent.click(screen.getByTestId('agent-schedule-confirm-ok-sched_2'));
        await waitFor(() => {
            expect(deleteSpy).toHaveBeenCalledWith('sched_2');
            expect(screen.queryByTestId('agent-schedule-card-sched_2')).not.toBeInTheDocument();
        });
    });

    test('validates custom cron live and blocks sub-5-minute expressions', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedules-new-btn')).toBeInTheDocument();
        });
        await userEvent.click(screen.getByTestId('agent-schedules-new-btn'));

        await userEvent.type(screen.getByTestId('agent-schedule-prompt-input'), 'Check alerts');
        await userEvent.click(screen.getByTestId('agent-schedule-preset-custom'));

        const cronInput = screen.getByTestId('agent-schedule-cron-input');
        await userEvent.clear(cronInput);
        await userEvent.type(cronInput, '*/2 * * * *');

        expect(screen.getByTestId('agent-schedule-cron-error')).toHaveTextContent(/5 minutes/i);
        expect(screen.getByTestId('agent-schedule-form-submit')).toBeDisabled();

        // Fix to valid 15-minute cron
        await userEvent.clear(cronInput);
        await userEvent.type(cronInput, '*/15 * * * *');

        expect(screen.queryByTestId('agent-schedule-cron-error')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-schedule-cadence-preview')).toHaveTextContent('Every 15 minutes');
        expect(screen.getByTestId('agent-schedule-form-submit')).toBeEnabled();
    });

    test('edits an existing schedule, switches preset to interval, and saves PATCH with cwd=""', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([sampleSchedules[0]]);
        const updateSpy = jest.spyOn(scheduleApi, 'updateAgentSchedule').mockResolvedValue({
            ...sampleSchedules[0],
            title: 'Updated Standup',
            cron_expr: '',
            interval_seconds: 21600,
        });

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedule-edit-sched_1')).toBeInTheDocument();
        });

        await userEvent.click(screen.getByTestId('agent-schedule-edit-sched_1'));
        expect(screen.getByTestId('agent-schedule-title-input')).toHaveValue('Morning Standup Digest');
        expect(screen.getByTestId('agent-schedule-cadence-preview')).toHaveTextContent('Weekdays at 09:00 UTC');

        const titleInput = screen.getByTestId('agent-schedule-title-input');
        await userEvent.clear(titleInput);
        await userEvent.type(titleInput, 'Updated Standup');

        await userEvent.click(screen.getByTestId('agent-schedule-preset-interval'));
        await userEvent.selectOptions(screen.getByTestId('agent-schedule-interval-select'), '21600');
        expect(screen.getByTestId('agent-schedule-cadence-preview')).toHaveTextContent('Every 6 hours');

        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('sched_1', expect.objectContaining({
                title: 'Updated Standup',
                cron_expr: '',
                interval_seconds: 21600,
                cwd: '',
            }));
            expect(screen.getByTestId('agent-schedule-cadence-sched_1')).toHaveTextContent('Every 6 hours');
        });
    });

    test('preserves top-of-hour 0 * * * * cron alignment when editing an unrelated field', async () => {
        const hourlyCronSchedule: AgentSchedule = {
            ...sampleSchedules[0],
            id: 'sched_hourly_cron',
            title: 'Top-of-hour Report',
            cron_expr: '0 * * * *',
            interval_seconds: 0,
        };
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([hourlyCronSchedule]);
        const updateSpy = jest.spyOn(scheduleApi, 'updateAgentSchedule').mockResolvedValue({
            ...hourlyCronSchedule,
            title: 'Renamed Hourly Report',
        });

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedule-edit-sched_hourly_cron')).toBeInTheDocument();
        });

        await userEvent.click(screen.getByTestId('agent-schedule-edit-sched_hourly_cron'));
        expect(screen.getByTestId('agent-schedule-preset-custom')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('agent-schedule-cron-input')).toHaveValue('0 * * * *');

        const titleInput = screen.getByTestId('agent-schedule-title-input');
        await userEvent.clear(titleInput);
        await userEvent.type(titleInput, 'Renamed Hourly Report');
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('sched_hourly_cron', expect.objectContaining({
                title: 'Renamed Hourly Report',
                cron_expr: '0 * * * *',
                interval_seconds: 0,
            }));
        });
    });

    test('preserves original runtime_mode (full-access / auto-accept-edits) on unrelated edit unless user changes selector', async () => {
        const fullAccessSchedule: AgentSchedule = {
            ...sampleSchedules[0],
            id: 'sched_full',
            title: 'Full Access Job',
            runtime_mode: 'full-access',
        };
        const autoEditsSchedule: AgentSchedule = {
            ...sampleSchedules[0],
            id: 'sched_edits',
            title: 'Auto Accept Edits Job',
            runtime_mode: 'auto-accept-edits',
        };
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([fullAccessSchedule, autoEditsSchedule]);
        const updateSpy = jest.spyOn(scheduleApi, 'updateAgentSchedule').
            mockResolvedValueOnce({...fullAccessSchedule, title: 'Full Access Renamed'}).
            mockResolvedValueOnce({...autoEditsSchedule, title: 'Auto Edits Renamed'}).
            mockResolvedValueOnce({...fullAccessSchedule, title: 'Full Access Renamed', runtime_mode: 'approval-required'});

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedule-edit-sched_full')).toBeInTheDocument();
        });

        // 1. Edit only title on full-access schedule -> preserves runtime_mode: 'full-access'
        await userEvent.click(screen.getByTestId('agent-schedule-edit-sched_full'));
        const titleInput = screen.getByTestId('agent-schedule-title-input');
        await userEvent.clear(titleInput);
        await userEvent.type(titleInput, 'Full Access Renamed');
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenNthCalledWith(1, 'sched_full', expect.objectContaining({
                title: 'Full Access Renamed',
                runtime_mode: 'full-access',
            }));
        });

        // 2. Edit only title on auto-accept-edits schedule -> preserves runtime_mode: 'auto-accept-edits'
        await userEvent.click(screen.getByTestId('agent-schedule-edit-sched_edits'));
        const editsTitleInput = screen.getByTestId('agent-schedule-title-input');
        await userEvent.clear(editsTitleInput);
        await userEvent.type(editsTitleInput, 'Auto Edits Renamed');
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenNthCalledWith(2, 'sched_edits', expect.objectContaining({
                title: 'Auto Edits Renamed',
                runtime_mode: 'auto-accept-edits',
            }));
        });

        // 3. Explicitly changing the execution mode selector sends the newly chosen mode
        await userEvent.click(screen.getByTestId('agent-schedule-edit-sched_full'));
        await userEvent.click(screen.getByTestId('agent-schedule-mode-ask'));
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenNthCalledWith(3, 'sched_full', expect.objectContaining({
                runtime_mode: 'approval-required',
            }));
        });
    });

    test('sends explicit empty driver and model in PATCH when switching provider to Workspace default', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([sampleSchedules[0]]);
        const updateSpy = jest.spyOn(scheduleApi, 'updateAgentSchedule').mockResolvedValue({
            ...sampleSchedules[0],
            driver: undefined,
            model: '',
        });

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            signedInState,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-schedule-edit-sched_1')).toBeInTheDocument();
        });

        await userEvent.click(screen.getByTestId('agent-schedule-edit-sched_1'));
        expect(screen.getByTestId('agent-schedule-provider-select')).toHaveValue('claude');
        expect(screen.getByTestId('agent-schedule-model-select')).toHaveValue('claude-sonnet-4-5');

        await userEvent.selectOptions(screen.getByTestId('agent-schedule-provider-select'), '');
        await userEvent.click(screen.getByTestId('agent-schedule-form-submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledTimes(1);
            const [, patch] = updateSpy.mock.calls[0];
            expect(patch).toHaveProperty('driver', '');
            expect(patch).toHaveProperty('model', '');
        });
    });

    test('preserves unsaved draft when providers array refreshes after externalCreateNonce opens form', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([]);

        const {rerender} = renderWithContext(
            <AgentSchedulesPanel
                providers={[eligibleClaude]}
                externalCreateNonce={1}
                hideToolbar={true}
            />,
            signedInState,
        );

        const promptInput = await screen.findByTestId('agent-schedule-prompt-input');
        await userEvent.type(promptInput, 'Keep this draft intact');
        expect(promptInput).toHaveValue('Keep this draft intact');

        // Rerender with a new providers array reference (simulating background refresh)
        rerender(
            <AgentSchedulesPanel
                providers={[{...eligibleClaude}]}
                externalCreateNonce={1}
                hideToolbar={true}
            />,
        );

        expect(screen.getByTestId('agent-schedule-prompt-input')).toHaveValue('Keep this draft intact');
    });

    test('formats Next run and Last run timestamps with explicit GMT offset for America/New_York', async () => {
        jest.spyOn(scheduleApi, 'listAgentSchedules').mockResolvedValue([sampleSchedules[0]]);

        renderWithContext(
            <AgentSchedulesPanel providers={[eligibleClaude]}/>,
            {
                entities: {
                    users: {
                        currentUserId: 'user_1',
                        profiles: {
                            user_1: {
                                id: 'user_1',
                                timezone: {
                                    useAutomaticTimezone: 'false',
                                    manualTimezone: 'America/New_York',
                                    automaticTimezone: '',
                                },
                            },
                        },
                    },
                },
            },
        );

        const card = await screen.findByTestId('agent-schedule-card-sched_1');
        expect(card.textContent).toMatch(/GMT[+-]\d+/);
    });
});
