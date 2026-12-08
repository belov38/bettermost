// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {firstValueFrom, of as of$} from 'rxjs';

import {
    AGENT_HARNESS_USER_ACCESS_PROP_KEY,
    fetchIsAgentHarnessEnabled,
    getUserAgentHarnessAccessOverride,
    isHiddenAgentDmChannel,
    normalizeAgentHarnessAccessMode,
    observeIsAgentHarnessEnabled,
    resolveAgentHarnessAccess,
    SYSTEM_AGENT_BOT_USERNAME,
} from '@agents/queries/harness';
import {General} from '@constants';
import * as SystemQueries from '@queries/servers/system';
import * as UserQueries from '@queries/servers/user';

import type {Database} from '@nozbe/watermelondb';
import type UserModel from '@typings/database/models/servers/user';

jest.mock('@queries/servers/system', () => ({
    getConfigValue: jest.fn(),
    observeConfigBooleanValue: jest.fn(),
    observeConfigValue: jest.fn(),
}));

jest.mock('@queries/servers/user', () => ({
    getCurrentUser: jest.fn(),
    observeCurrentUser: jest.fn(),
    queryUsersByUsername: jest.fn(),
}));

const mockDb = {} as Database;

describe('agents/queries/harness per-user access', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('pure helpers normalize mode, parse override, and resolve matrix', () => {
        expect(normalizeAgentHarnessAccessMode(undefined)).toBe('all');
        expect(normalizeAgentHarnessAccessMode('ALLOWLIST')).toBe('allowlist');
        expect(normalizeAgentHarnessAccessMode('other')).toBe('all');

        expect(getUserAgentHarnessAccessOverride(null)).toBe('inherit');
        expect(getUserAgentHarnessAccessOverride({[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: ' ENABLED '})).toBe('enabled');
        expect(getUserAgentHarnessAccessOverride({[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'disabled'})).toBe('disabled');
        expect(getUserAgentHarnessAccessOverride({[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'bogus'})).toBe('inherit');

        expect(resolveAgentHarnessAccess(false, 'all', 'enabled')).toBe(false);
        expect(resolveAgentHarnessAccess(true, 'all', 'inherit')).toBe(true);
        expect(resolveAgentHarnessAccess(true, 'all', 'disabled')).toBe(false);
        expect(resolveAgentHarnessAccess(true, 'allowlist', 'inherit')).toBe(false);
        expect(resolveAgentHarnessAccess(true, 'allowlist', 'enabled')).toBe(true);
        expect(resolveAgentHarnessAccess(true, 'allowlist', 'disabled')).toBe(false);
    });

    test('observeIsAgentHarnessEnabled reacts to server config, access mode, and user override', async () => {
        (SystemQueries.observeConfigBooleanValue as jest.Mock).mockReturnValue(of$(true));
        (SystemQueries.observeConfigValue as jest.Mock).mockReturnValue(of$('allowlist'));
        (UserQueries.observeCurrentUser as jest.Mock).mockReturnValue(of$({
            isBot: false,
            deleteAt: 0,
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'},
        } as unknown as UserModel));

        expect(await firstValueFrom(observeIsAgentHarnessEnabled(mockDb))).toBe(true);

        (UserQueries.observeCurrentUser as jest.Mock).mockReturnValue(of$({
            isBot: false,
            deleteAt: 0,
            props: {},
        } as unknown as UserModel));
        expect(await firstValueFrom(observeIsAgentHarnessEnabled(mockDb))).toBe(false);

        (SystemQueries.observeConfigValue as jest.Mock).mockReturnValue(of$('all'));
        (UserQueries.observeCurrentUser as jest.Mock).mockReturnValue(of$({
            isBot: false,
            deleteAt: 0,
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'disabled'},
        } as unknown as UserModel));
        expect(await firstValueFrom(observeIsAgentHarnessEnabled(mockDb))).toBe(false);
    });

    test('fetchIsAgentHarnessEnabled respects allowlist and rejects bot/deactivated users', async () => {
        (SystemQueries.getConfigValue as jest.Mock).mockImplementation((_db, key: string) => {
            if (key === 'EnableAgentHarness') {
                return Promise.resolve('true');
            }
            if (key === 'AgentHarnessAccessMode') {
                return Promise.resolve('allowlist');
            }
            return Promise.resolve(undefined);
        });
        (UserQueries.getCurrentUser as jest.Mock).mockResolvedValue({
            isBot: false,
            deleteAt: 0,
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'},
        } as unknown as UserModel);

        expect(await fetchIsAgentHarnessEnabled(mockDb)).toBe(true);

        (UserQueries.getCurrentUser as jest.Mock).mockResolvedValue({
            isBot: true,
            deleteAt: 0,
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'},
        } as unknown as UserModel);
        expect(await fetchIsAgentHarnessEnabled(mockDb)).toBe(false);

        (UserQueries.getCurrentUser as jest.Mock).mockResolvedValue({
            isBot: false,
            deleteAt: 1234,
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'},
        } as unknown as UserModel);
        expect(await fetchIsAgentHarnessEnabled(mockDb)).toBe(false);
    });

    test('shouldUpdateUserRecord accepts access-only self updates with unchanged update_at', () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const {shouldUpdateUserRecord} = require('@database/operator/server_data_operator/comparators/user');
        const existing = {
            updateAt: 1000,
            status: 'online',
            props: {},
        } as unknown as UserModel;

        // Authoritative self update with same update_at and changed agent_harness_access -> must update
        expect(shouldUpdateUserRecord(existing, {
            update_at: 1000,
            status: 'online',
            notify_props: {email: 'true'},
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'},
        })).toBe(true);

        // Resetting back to inherit (explicit 'inherit' from authoritative self payload) with same update_at -> must update
        const existingEnabled = {
            updateAt: 1000,
            status: 'online',
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'},
        } as unknown as UserModel;
        expect(shouldUpdateUserRecord(existingEnabled, {
            update_at: 1000,
            status: 'online',
            notify_props: {email: 'true'},
            props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'inherit'},
        })).toBe(true);

        // Admin bulk profile (retains notify_props, omits agent_harness_access) with same update_at -> must NOT overwrite
        expect(shouldUpdateUserRecord(existingEnabled, {
            update_at: 1000,
            status: 'online',
            notify_props: {email: 'true'},
        })).toBe(false);

        // Sanitized peer payload (no notify_props) with same update_at -> must NOT overwrite
        expect(shouldUpdateUserRecord(existingEnabled, {
            update_at: 1000,
            status: 'online',
        })).toBe(false);
    });

    test('isHiddenAgentDmChannel hides @bettermost-agent DM only when harness is enabled', () => {
        const botDmByName = {type: General.DM_CHANNEL, name: 'user1__bot1', displayName: 'AI Agent'};
        const botDmByDisplayName = {type: General.DM_CHANNEL, name: 'user1__unknown', displayName: SYSTEM_AGENT_BOT_USERNAME};
        const humanDm = {type: General.DM_CHANNEL, name: 'user1__user2', displayName: 'alice'};
        const publicChannel = {type: General.OPEN_CHANNEL, name: SYSTEM_AGENT_BOT_USERNAME, displayName: SYSTEM_AGENT_BOT_USERNAME};

        expect(isHiddenAgentDmChannel(botDmByName, 'user1', 'bot1', true)).toBe(true);
        expect(isHiddenAgentDmChannel(botDmByDisplayName, 'user1', '', true)).toBe(true);
        expect(isHiddenAgentDmChannel(botDmByName, 'user1', 'bot1', false)).toBe(false);
        expect(isHiddenAgentDmChannel(humanDm, 'user1', 'bot1', true)).toBe(false);
        expect(isHiddenAgentDmChannel(publicChannel, 'user1', 'bot1', true)).toBe(false);
    });
});
