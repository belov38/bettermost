// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {
    loadAgentSoundEnabled,
    saveAgentSoundEnabled,
} from 'components/agent_harness/agent_sound_preference';
import AgentChimesSetting from 'components/user_settings/notifications/agent_chimes_setting';

import {renderWithContext, screen, userEvent} from 'tests/react_testing_utils';

describe('components/user_settings/notifications/AgentChimesSetting', () => {
    beforeEach(() => {
        window.localStorage.clear();
    });

    test('reads and persists bm_agent_sidebar_sound_v1 per userId and notifies listeners', async () => {
        saveAgentSoundEnabled('u1', true);
        const onUpdateSection = jest.fn();

        renderWithContext(
            <AgentChimesSetting
                userId='u1'
                active={true}
                areAllSectionsInactive={false}
                updateSection={onUpdateSection}
            />,
        );

        expect(screen.getByTestId('agent-chimes-radio-on')).toBeChecked();
        expect(screen.getByTestId('agent-chimes-radio-off')).not.toBeChecked();

        await userEvent.click(screen.getByTestId('agent-chimes-radio-off'));
        await userEvent.click(screen.getByTestId('saveSetting'));

        expect(loadAgentSoundEnabled('u1')).toBe(false);
        expect(window.localStorage.getItem('bm_agent_sidebar_sound_v1:u1')).toBe('0');
        expect(onUpdateSection).toHaveBeenCalledWith('');
    });
});
