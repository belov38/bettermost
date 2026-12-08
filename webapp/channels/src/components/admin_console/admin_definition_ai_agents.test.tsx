// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import AdminDefinition from './admin_definition';
import type {AdminDefinitionSetting, AdminDefinitionSubSectionSchema} from './types';

describe('AdminDefinition - AI Agents section', () => {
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
        }
    });
});
