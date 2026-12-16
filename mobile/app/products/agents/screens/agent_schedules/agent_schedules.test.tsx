// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';
import {createIntl} from 'react-intl';
import {Alert} from 'react-native';

import * as localThreadActions from '@actions/local/thread';
import * as channelActions from '@actions/remote/channel';
import * as postActions from '@actions/remote/post';
import * as harnessActions from '@agents/actions/remote/harness';
import harnessStore from '@agents/store/harness_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import AgentSchedulesScreen from './agent_schedules';
import {createDefaultPreset, formatScheduleHuman, nextPresetTime, validateCronExpression} from './schedule_presets';

import type {AgentProviderInstance, AgentSchedule} from '@agents/types';

const SERVER_URL = 'https://schedules-test.bettermost.test';

jest.mock('@context/server', () => ({
    useServerUrl: () => SERVER_URL,
}));

jest.mock('@actions/remote/channel', () => ({
    fetchMyChannel: jest.fn(() => Promise.resolve({})),
}));

jest.mock('@actions/remote/post', () => ({
    fetchPostThread: jest.fn(() => Promise.resolve({
        posts: [{id: 'root_post_99', root_id: '', channel_id: 'ch_99', delete_at: 0}],
    })),
}));

jest.mock('@actions/local/thread', () => ({
    switchToThread: jest.fn(() => Promise.resolve({})),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
}));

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
    models: [{id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', is_default: true}],
    update_at: 1000,
};

function makeSchedule(overrides: Partial<AgentSchedule> = {}): AgentSchedule {
    return {
        id: 'sched_1',
        user_id: 'u1',
        bot_user_id: 'bot_1',
        channel_id: '',
        title: 'Daily Standup',
        prompt: 'Summarize updates',
        cron_expr: '0 9 * * *',
        interval_seconds: 0,
        next_run_at: 1770022800000,
        last_run_at: 1769936400000,
        last_run_id: 'run_42',
        last_error: '',
        driver: 'claude',
        model: 'claude-sonnet-4-5',
        cwd: '',
        runtime_mode: 'full-access',
        enabled: true,
        create_at: 1000,
        update_at: 2000,
        delete_at: 0,
        ...overrides,
    };
}

describe('agents/screens/agent_schedules/AgentSchedulesScreen', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER_URL);
        jest.spyOn(harnessActions, 'fetchHarnessProviders').mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [eligibleClaude]);
            return {data: [eligibleClaude]};
        });
    });

    test('renders starter templates when empty and creates a schedule with cwd=""', async () => {
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [], 1, 0);
            return {data: []};
        });
        const created = makeSchedule({id: 'sched_created', title: 'Morning team digest', cron_expr: '0 9 * * 1-5'});
        const createSpy = jest.spyOn(harnessActions, 'createHarnessSchedule').mockImplementation(async () => {
            harnessStore.upsertSchedule(SERVER_URL, created);
            return {data: created};
        });

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.empty')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_schedules.template.morning-digest'));
        expect(getByTestId('agent_schedules.form')).toBeTruthy();
        expect(getByTestId('agent_schedules.form.preview')).toBeTruthy();

        const askModeBtn = getByTestId('agent_schedules.form.mode.ask');
        const autoModeBtn = getByTestId('agent_schedules.form.mode.auto');
        expect(askModeBtn.props.accessibilityRole).toBe('radio');
        expect(askModeBtn.props.accessibilityState).toEqual({checked: true});
        expect(autoModeBtn.props.accessibilityRole).toBe('radio');
        expect(autoModeBtn.props.accessibilityState).toEqual({checked: false});

        fireEvent.press(getByTestId('agent_schedules.form.submit'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(SERVER_URL, expect.objectContaining({
                title: 'Morning team digest',
                cron_expr: '0 9 * * 1-5',
                cwd: '',
                enabled: true,
                runtime_mode: 'approval-required',
            }));
        });
    });

    test('title-only edit preserves inherited driver + explicit model, cwd, runtime_mode, and untouched server-valid timing', async () => {
        const sched = makeSchedule({
            id: 'sched_edit',
            title: 'Old Title',
            cron_expr: '@every 15m',
            driver: undefined,
            model: 'claude-opus-4-6',
            cwd: '/workspace/backend',
            runtime_mode: undefined,
        });
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [sched], 1, 0);
            return {data: [sched]};
        });
        const updateSpy = jest.spyOn(harnessActions, 'updateHarnessSchedule').mockResolvedValue({
            data: {...sched, title: 'Renamed Title'},
        });

        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.edit.sched_edit')).toBeTruthy();
        });

        // List distinguishes inherited mode instead of labeling it Autonomous
        expect(getByText(/Organization default/)).toBeTruthy();

        fireEvent.press(getByTestId('agent_schedules.edit.sched_edit'));
        expect(getByTestId('agent_schedules.form.mode.ask').props.accessibilityState).toEqual({checked: false});
        expect(getByTestId('agent_schedules.form.mode.auto').props.accessibilityState).toEqual({checked: false});

        fireEvent.changeText(getByTestId('agent_schedules.form.title'), 'Renamed Title');
        fireEvent.press(getByTestId('agent_schedules.form.submit'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith(SERVER_URL, 'sched_edit', {title: 'Renamed Title'});
        });
    });

    test('hydrates thread and channel before opening and shows error when post or navigation fails', async () => {
        const sched = makeSchedule();
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [sched], 1, 0);
            return {data: [sched]};
        });
        const runSpy = jest.spyOn(harnessActions, 'fetchHarnessRunDetail').
            mockResolvedValue({
                data: {
                    run: {
                        id: 'run_42',
                        agent_thread_id: 'th_99',
                        trigger_post_id: 'root_post_99',
                        driver_kind: 'claude',
                        status: 'completed',
                        started_at: 1000,
                        completed_at: 2000,
                        create_at: 1000,
                    },
                    items: [],
                    requests: [],
                },
            });

        (postActions.fetchPostThread as jest.Mock).
            mockResolvedValueOnce({posts: [{id: 'root_post_99', root_id: '', channel_id: 'ch_99', delete_at: 0}]}).
            mockResolvedValueOnce({posts: [{id: 'root_post_99', root_id: '', channel_id: 'ch_99', delete_at: 0}]}).
            mockResolvedValueOnce({error: 'Not found'});

        (localThreadActions.switchToThread as jest.Mock).
            mockResolvedValueOnce({}).
            mockResolvedValueOnce({error: new Error('Channel not found')});

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.last_run_link.sched_1')).toBeTruthy();
        });

        // 1. Valid run hydrates thread + persists uncached channel then switches
        fireEvent.press(getByTestId('agent_schedules.last_run_link.sched_1'));
        await waitFor(() => {
            expect(runSpy).toHaveBeenCalledWith(SERVER_URL, 'run_42');
            expect(postActions.fetchPostThread).toHaveBeenCalledWith(SERVER_URL, 'root_post_99');
            expect(channelActions.fetchMyChannel).toHaveBeenCalledWith(SERVER_URL, '', 'ch_99');
            expect(localThreadActions.switchToThread).toHaveBeenCalledWith(SERVER_URL, 'root_post_99', false);
        });

        // 2. Inner navigation failure surfaces inline alert
        fireEvent.press(getByTestId('agent_schedules.last_run_link.sched_1'));
        await waitFor(() => {
            expect(getByTestId('agent_schedules.error_alert')).toBeTruthy();
        });

        // 3. Missing post does not attempt switch
        fireEvent.press(getByTestId('agent_schedules.last_run_link.sched_1'));
        await waitFor(() => {
            expect(postActions.fetchPostThread).toHaveBeenCalledTimes(3);
        });
        expect(localThreadActions.switchToThread).toHaveBeenCalledTimes(2);
    });

    test('validates HH:MM time, all 5 cron fields, @every durations, weekday ranges, and real fire-time spacing', async () => {
        expect(validateCronExpression('0,1 * * * *').valid).toBe(false);
        expect(validateCronExpression('59,0 * * * *').valid).toBe(false);
        expect(validateCronExpression('0-10 * * * *').valid).toBe(false);
        expect(validateCronExpression('0 25 * * *').valid).toBe(false);
        expect(validateCronExpression('0 9 32 * *').valid).toBe(false);
        expect(validateCronExpression('@every 2m').valid).toBe(false);
        expect(validateCronExpression('0,59 9,10 * * *').valid).toBe(false);
        expect(validateCronExpression('0,59 0,23 * * MON,TUE').valid).toBe(false);
        expect(validateCronExpression('@every 3000000h').valid).toBe(false);
        expect(validateCronExpression('@every 9223372036s854775us808ns').valid).toBe(false);

        expect(validateCronExpression('@every 9223372036854775807ns').valid).toBe(true);
        expect(validateCronExpression('@every 0.0833333333333333334h').valid).toBe(true);
        expect(validateCronExpression('0,59 9 * * *').valid).toBe(true);
        expect(validateCronExpression('0,59 0,23 * * MON').valid).toBe(true);
        expect(validateCronExpression('0,59 0,23 9 * MON').valid).toBe(true);
        expect(validateCronExpression('*/90 * * * *').valid).toBe(true);
        expect(formatScheduleHuman({cron_expr: '*/90 * * * *', interval_seconds: 0}, createIntl({locale: 'en'}))).toBe('Every hour');
        expect(validateCronExpression('0 9 * * FRI-SUN').valid).toBe(true);
        expect(validateCronExpression('@every 15m').valid).toBe(true);
        expect(validateCronExpression('@every +5m').valid).toBe(true);
        expect(validateCronExpression('@every 1.5h').valid).toBe(true);
        expect(validateCronExpression('@hourly').valid).toBe(true);
        expect(validateCronExpression('@monthly').valid).toBe(true);
        expect(validateCronExpression('@daily').valid).toBe(true);

        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [], 1, 0);
            return {data: []};
        });

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.create_button')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_schedules.create_button'));
        fireEvent.changeText(getByTestId('agent_schedules.form.prompt'), 'Ping status');
        fireEvent.changeText(getByTestId('agent_schedules.form.time'), '99:99');
        expect(getByTestId('agent_schedules.form.time_error')).toBeTruthy();
        expect(getByTestId('agent_schedules.form.submit').props.accessibilityState?.disabled ?? getByTestId('agent_schedules.form.submit').props.disabled).toBeTruthy();

        fireEvent.press(getByTestId('agent_schedules.form.preset.custom'));
        fireEvent.changeText(getByTestId('agent_schedules.form.cron'), '0 25 * * *');
        expect(getByTestId('agent_schedules.form.cron_error')).toBeTruthy();
    });

    test('tracks per-schedule busy state independently across overlapping actions', async () => {
        const s1 = makeSchedule({id: 'sched_a', title: 'Alpha'});
        const s2 = makeSchedule({id: 'sched_b', title: 'Beta'});
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [s1, s2], 1, 0);
            return {data: [s1, s2]};
        });

        let resolveA!: (v: {error?: string}) => void;
        let resolveB!: (v: {error?: string}) => void;
        jest.spyOn(harnessActions, 'runHarnessScheduleNow').
            mockImplementationOnce(() => new Promise((r) => {
                resolveA = r;
            })).
            mockImplementationOnce(() => new Promise((r) => {
                resolveB = r;
            }));

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.run.sched_a')).toBeTruthy();
            expect(getByTestId('agent_schedules.run.sched_b')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_schedules.run.sched_a'));
        fireEvent.press(getByTestId('agent_schedules.run.sched_b'));

        await waitFor(() => {
            expect(getByTestId('agent_schedules.run.sched_a').props.accessibilityState?.disabled ?? getByTestId('agent_schedules.run.sched_a').props.disabled).toBeTruthy();
            expect(getByTestId('agent_schedules.run.sched_b').props.accessibilityState?.disabled ?? getByTestId('agent_schedules.run.sched_b').props.disabled).toBeTruthy();
        });

        resolveA({});
        await waitFor(() => {
            expect(getByTestId('agent_schedules.run.sched_a').props.accessibilityState?.disabled ?? getByTestId('agent_schedules.run.sched_a').props.disabled).toBeFalsy();
            expect(getByTestId('agent_schedules.run.sched_b').props.accessibilityState?.disabled ?? getByTestId('agent_schedules.run.sched_b').props.disabled).toBeTruthy();
        });

        resolveB({});
        await waitFor(() => {
            expect(getByTestId('agent_schedules.run.sched_b').props.accessibilityState?.disabled ?? getByTestId('agent_schedules.run.sched_b').props.disabled).toBeFalsy();
        });
    });

    test('includes credential-free Codex (auth_required=false) and excludes unauthenticated providers', async () => {
        const customCodex: AgentProviderInstance = {
            ...eligibleClaude,
            id: 'prov_codex',
            driver_kind: 'codex',
            display_name: 'Codex',
            auth_status: 'unknown',
            capabilities: {
                ...eligibleClaude.capabilities,
                auth_required: false,
            },
            models: [{id: 'custom-gpt', display_name: 'Custom GPT', is_default: true}],
        };
        const unauthAntigravity: AgentProviderInstance = {
            ...eligibleClaude,
            id: 'prov_agy',
            driver_kind: 'antigravity',
            display_name: 'Antigravity',
            auth_status: 'unauthenticated',
            models: [],
        };
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [], 1, 0);
            return {data: []};
        });
        jest.spyOn(harnessActions, 'fetchHarnessProviders').mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [unauthAntigravity, customCodex]);
            return {data: [unauthAntigravity, customCodex]};
        });

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.create_button')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_schedules.create_button'));

        expect(getByTestId('agent_schedules.form.driver.codex')).toBeTruthy();
        expect(queryByTestId('agent_schedules.form.driver.antigravity')).toBeNull();
    });

    test('preserves selected ACP provider_instance_id when multiple ACP instances are configured', async () => {
        const acpCopilot: AgentProviderInstance = {
            ...eligibleClaude,
            id: 'prov_acp_copilot',
            driver_kind: 'acp',
            instance_key: 'github-copilot-cli',
            display_name: 'GitHub Copilot',
            models: [{id: 'gpt-5', display_name: 'GPT-5', is_default: true}],
        };
        const acpKimi: AgentProviderInstance = {
            ...eligibleClaude,
            id: 'prov_acp_kimi',
            driver_kind: 'acp',
            instance_key: 'kimi-cli',
            display_name: 'Kimi Code',
            models: [{id: 'kimi-k2', display_name: 'Kimi K2', is_default: true}],
        };
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [], 1, 0);
            return {data: []};
        });
        jest.spyOn(harnessActions, 'fetchHarnessProviders').mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [acpCopilot, acpKimi]);
            return {data: [acpCopilot, acpKimi]};
        });
        const createSpy = jest.spyOn(harnessActions, 'createHarnessSchedule').mockResolvedValue({
            data: makeSchedule({
                id: 'sched_acp_1',
                driver: 'acp',
                provider_instance_id: 'prov_acp_kimi',
                model: 'kimi-k2',
            }),
        });

        const {getByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_schedules.create_button')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_schedules.create_button'));
        fireEvent.changeText(getByTestId('agent_schedules.form.prompt'), 'Check status with Kimi');
        fireEvent.press(getByTestId('agent_schedules.form.driver.acp.kimi-cli'));
        fireEvent.press(getByTestId('agent_schedules.form.submit'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(SERVER_URL, expect.objectContaining({
                driver: 'acp',
                provider_instance_id: 'prov_acp_kimi',
                model: 'kimi-k2',
            }));
        });
    });

    test.each(['morning-digest', 'friday-wrapup', 'daily-inbox-check'])('uses the configured mode when supported in %s', async (id) => {
        const provider: AgentProviderInstance = {...eligibleClaude, capabilities: {...eligibleClaude.capabilities, runtime_modes: ['auto', 'full-access']}};
        jest.spyOn(harnessActions, 'fetchHarnessProviders').mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [provider]);
            return {data: [provider]};
        });
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockResolvedValue({data: []});
        const create = jest.spyOn(harnessActions, 'createHarnessSchedule').mockResolvedValue({});
        const {getByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen
                isHarnessEnabled={true}
                defaultRuntimeMode='auto'
            />,
        );
        fireEvent.press(getByTestId(`agent_schedules.template.${id}`));
        expect(getByTestId('agent_schedules.form.mode.runtime-auto')).toBeChecked();
        fireEvent.press(getByTestId('agent_schedules.form.submit'));
        await waitFor(() => expect(create).toHaveBeenCalledWith(SERVER_URL, expect.objectContaining({runtime_mode: 'auto'})));
    });

    test('requires an explicit selection instead of upgrading a restricted template', async () => {
        const provider: AgentProviderInstance = {...eligibleClaude, capabilities: {...eligibleClaude.capabilities, runtime_modes: ['full-access']}};
        jest.spyOn(harnessActions, 'fetchHarnessProviders').mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [provider]);
            return {data: [provider]};
        });
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockResolvedValue({data: []});
        const create = jest.spyOn(harnessActions, 'createHarnessSchedule').mockResolvedValue({});
        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <AgentSchedulesScreen
                isHarnessEnabled={true}
                defaultRuntimeMode='approval-required'
            />,
        );
        fireEvent.press(getByTestId('agent_schedules.template.morning-digest'));
        expect(getByTestId('agent_schedules.form.mode.unavailable')).toBeVisible();
        expect(queryByTestId('agent_schedules.form.mode.ask')).toBeNull();
        expect(getByTestId('agent_schedules.form.submit')).toBeDisabled();
        fireEvent.press(getByTestId('agent_schedules.form.submit'));
        expect(create).not.toHaveBeenCalled();
        fireEvent.press(getByTestId('agent_schedules.form.mode.auto'));
        fireEvent.press(getByTestId('agent_schedules.form.submit'));
        await waitFor(() => expect(create).toHaveBeenCalledWith(SERVER_URL, expect.objectContaining({runtime_mode: 'full-access'})));
    });

    test.each(['auto', 'auto-accept-edits'] as const)('keeps existing %s and channel destination on a title-only edit', async (mode) => {
        const schedule = makeSchedule({channel_id: 'finance', runtime_mode: mode, enabled: false});
        harnessStore.setSchedules(SERVER_URL, [schedule], 1, 0);
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockResolvedValue({data: [schedule]});
        const update = jest.spyOn(harnessActions, 'updateHarnessSchedule').mockResolvedValue({});
        const run = jest.spyOn(harnessActions, 'runHarnessScheduleNow').mockResolvedValue({});
        const alert = jest.spyOn(Alert, 'alert');
        const {getByTestId, getByText} = renderWithIntlAndTheme(<AgentSchedulesScreen isHarnessEnabled={true}/>);
        fireEvent.press(getByTestId('agent_schedules.run.sched_1'));
        expect(alert.mock.calls[0][1]).toContain('under your name');
        expect(run).not.toHaveBeenCalled();
        fireEvent.press(getByTestId('agent_schedules.toggle.sched_1'));
        expect(alert.mock.calls[1][1]).toContain('under your name');
        expect(update).not.toHaveBeenCalled();
        await act(async () => {
            alert.mock.calls[0][2]?.[1]?.onPress?.();
        });
        expect(run).toHaveBeenCalledWith(SERVER_URL, 'sched_1');
        alert.mockRestore();
        fireEvent.press(getByTestId('agent_schedules.edit.sched_1'));
        expect(getByText(/under your name/)).toBeVisible();
        fireEvent.changeText(getByTestId('agent_schedules.form.title'), 'Finance summary');
        fireEvent.press(getByTestId('agent_schedules.form.submit'));
        await waitFor(() => expect(update).toHaveBeenCalledWith(SERVER_URL, 'sched_1', {title: 'Finance summary'}));
    });

    test('previews the next UTC wall clock occurrence across weekends and week boundaries', () => {
        const friday = Date.UTC(2026, 11, 18, 11);
        expect(nextPresetTime(createDefaultPreset(), friday)).toBe(Date.UTC(2026, 11, 21, 9));
        expect(nextPresetTime({...createDefaultPreset(), kind: 'weekly', weekday: 5}, friday)).toBe(Date.UTC(2026, 11, 25, 9));
        expect(nextPresetTime({...createDefaultPreset(), kind: 'interval'}, friday)).toBeUndefined();
    });
});
