// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Permissions from 'mattermost-redux/constants/permissions';
import {RESOURCE_KEYS, ResourceToSysConsolePermissionsTable} from 'mattermost-redux/constants/permissions_sysconsole';

import {getConsoleAccess} from 'selectors/admin_console';

import type {GlobalState} from 'types/store';

import AdminDefinition from './admin_definition';
import type {AdminDefinitionSetting, AdminDefinitionSubSectionSchema} from './types';

describe('AdminDefinition - AI Agents section', () => {
    test('every top-level AdminDefinition section is mapped for getConsoleAccess without throwing', () => {
        for (const key of Object.keys(AdminDefinition)) {
            const upperKey = key.toUpperCase() as keyof typeof RESOURCE_KEYS;
            if (upperKey in RESOURCE_KEYS && typeof RESOURCE_KEYS[upperKey] === 'object') {
                for (const entry of Object.values(RESOURCE_KEYS[upperKey])) {
                    expect(ResourceToSysConsolePermissionsTable[entry]).toBeDefined();
                }
            } else {
                expect(ResourceToSysConsolePermissionsTable[key]).toBeDefined();
            }
        }

        const state = {
            entities: {
                users: {
                    currentUserId: 'admin-1',
                    profiles: {
                        'admin-1': {id: 'admin-1', roles: 'system_admin system_user'},
                    },
                },
                roles: {
                    roles: {
                        system_admin: {
                            name: 'system_admin',
                            permissions: [Permissions.MANAGE_SYSTEM, Permissions.SYSCONSOLE_READ_PLUGINS, Permissions.SYSCONSOLE_WRITE_PLUGINS],
                        },
                    },
                },
            },
            plugins: {
                adminConsoleReducers: {},
            },
        } as unknown as GlobalState;

        const access = getConsoleAccess(state);
        expect(access.read.ai_agents).toBe(true);
    });

    test('exposes AI Agents configuration & access section restricted to system admins', () => {
        const section = AdminDefinition.ai_agents;
        expect(section).toBeDefined();
        expect(typeof section.isHidden).toBe('function');

        const isHidden = section.isHidden as (...args: any[]) => boolean;
        expect(isHidden({}, {}, undefined, false, undefined, undefined, false)).toBe(true);
        expect(isHidden({}, {}, undefined, false, undefined, undefined, true)).toBe(false);

        const subsection = section.subsections.configuration;
        expect(subsection.url).toBe('ai_agents/configuration');

        const schema = subsection.schema as AdminDefinitionSubSectionSchema;
        expect('settings' in schema).toBe(true);
        if ('settings' in schema && schema.settings) {
            const keys = schema.settings.map((s: AdminDefinitionSetting) => s.key);
            expect(keys).toEqual(expect.arrayContaining([
                'HarnessSettings.Enable',
                'HarnessSettings.AccessMode',
                'HarnessSettings.EnableChannelMentions',
                'HarnessSettings.DefaultDriver',
                'HarnessSettings.AntigravityCliChannel',
                'HarnessSettings.AutoUpdateProviders',
                'HarnessSettings.DefaultRuntimeMode',
                'HarnessSettings.MaxActiveRunsPerUser',
                'HarnessSettings.DefaultIdleSuspendMinutes',
                'AiAgentsUserAccess',
            ]));

            const mentionsSetting = schema.settings.find((s: AdminDefinitionSetting) => s.key === 'HarnessSettings.EnableChannelMentions');
            expect(mentionsSetting).toBeDefined();
            const isDisabled = mentionsSetting?.isDisabled as (...args: any[]) => boolean;

            // Disabling HarnessSettings.Enable must NOT disable EnableChannelMentions (which would overwrite it to false on Save).
            expect(isDisabled({}, {'HarnessSettings.Enable': false}, undefined, false, undefined, undefined, true)).toBe(false);
            expect(isDisabled({}, {'HarnessSettings.Enable': false}, undefined, false, undefined, undefined, false)).toBe(true);

            const autoUpdateSetting = schema.settings.find((s: AdminDefinitionSetting) => s.key === 'HarnessSettings.AutoUpdateProviders');
            expect(autoUpdateSetting).toBeDefined();
            const isAutoUpdateDisabled = autoUpdateSetting?.isDisabled as (...args: any[]) => boolean;
            expect(isAutoUpdateDisabled({}, {'HarnessSettings.Enable': false}, undefined, false, undefined, undefined, true)).toBe(false);
            expect(isAutoUpdateDisabled({}, {'HarnessSettings.Enable': false}, undefined, false, undefined, undefined, false)).toBe(true);

            const defaultDriverSetting = schema.settings.find((s: AdminDefinitionSetting) => s.key === 'HarnessSettings.DefaultDriver');
            expect(defaultDriverSetting).toBeDefined();
            let optionValues: string[] = [];
            if (defaultDriverSetting && 'options' in defaultDriverSetting && Array.isArray(defaultDriverSetting.options)) {
                optionValues = defaultDriverSetting.options.map((opt) => opt.value);
            }
            expect(optionValues).toEqual(expect.arrayContaining(['codex', 'claude', 'opencode', 'antigravity', 'acp']));
        }
    });
});
