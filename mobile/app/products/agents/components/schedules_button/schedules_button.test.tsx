// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, waitFor} from '@testing-library/react-native';
import React from 'react';

import * as harnessActions from '@agents/actions/remote/harness';
import harnessStore from '@agents/store/harness_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import SchedulesButton from './index';

import type {AgentSchedule} from '@agents/types';

const SERVER_URL = 'https://button-test.bettermost.test';

jest.mock('@context/server', () => ({
    useServerUrl: () => SERVER_URL,
}));

jest.mock('@hooks/device', () => ({
    useIsTablet: () => false,
}));

jest.mock('@agents/screens/navigation', () => ({
    goToAgentSchedules: jest.fn(),
}));

function makeSched(overrides: Partial<AgentSchedule> = {}): AgentSchedule {
    return {
        id: 's1',
        user_id: 'u1',
        bot_user_id: 'b1',
        title: 'Job 1',
        prompt: 'Check',
        cron_expr: '0 9 * * *',
        next_run_at: 1000,
        last_run_at: 0,
        last_error: '',
        enabled: true,
        create_at: 1,
        update_at: 1,
        delete_at: 0,
        ...overrides,
    };
}

describe('agents/components/schedules_button', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        harnessStore.removeServer(SERVER_URL);
    });

    test('renders at 0 with no count badge, shows total including paused, and amber dot only for enabled errors', async () => {
        jest.spyOn(harnessActions, 'fetchHarnessSchedules').mockImplementation(async () => {
            harnessStore.setSchedules(SERVER_URL, [], 1, 0);
            return {data: []};
        });

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <SchedulesButton/>,
        );

        await waitFor(() => {
            expect(getByTestId('channel_list.schedules.button')).toBeTruthy();
        });
        expect(queryByTestId('channel_list.schedules.count')).toBeNull();
        expect(queryByTestId('channel_list.schedules.attention_dot')).toBeNull();

        act(() => {
            harnessStore.setSchedules(SERVER_URL, [
                makeSched({id: 's_active', enabled: true, last_error: ''}),
                makeSched({id: 's_paused_err', enabled: false, last_error: 'old error'}),
            ], 2, 0);
        });

        expect(getByTestId('channel_list.schedules.count').props.children).toBe('2');
        expect(queryByTestId('channel_list.schedules.attention_dot')).toBeNull();

        act(() => {
            harnessStore.upsertSchedule(SERVER_URL, makeSched({id: 's_enabled_err', enabled: true, last_error: 'runner offline'}));
        });

        expect(getByTestId('channel_list.schedules.count').props.children).toBe('3');
        expect(getByTestId('channel_list.schedules.attention_dot')).toBeTruthy();
    });
});
