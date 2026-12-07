// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useState} from 'react';
import {FormattedMessage} from 'react-intl';

import {
    loadAgentSoundEnabled,
    saveAgentSoundEnabled,
    subscribeAgentSoundPreference,
} from 'components/agent_harness/agent_sound_preference';
import SettingItem from 'components/setting_item';
import SettingItemMax from 'components/setting_item_max';

type Props = {
    userId: string;
    active: boolean;
    areAllSectionsInactive: boolean;
    updateSection: (section: string) => void;
};

const SECTION_ID = 'agentChimes';

const AgentChimesSetting: React.FC<Props> = ({
    userId,
    active,
    areAllSectionsInactive,
    updateSection,
}) => {
    const [savedEnabled, setSavedEnabled] = useState<boolean>(() => loadAgentSoundEnabled(userId));
    const [draftEnabled, setDraftEnabled] = useState<boolean>(() => loadAgentSoundEnabled(userId));

    useEffect(() => {
        const initial = loadAgentSoundEnabled(userId);
        setSavedEnabled(initial);
        setDraftEnabled(initial);
        return subscribeAgentSoundPreference(userId, (next) => {
            setSavedEnabled(next);
            setDraftEnabled(next);
        });
    }, [userId]);

    const handleUpdateSection = useCallback((section: string) => {
        if (section === SECTION_ID) {
            setDraftEnabled(savedEnabled);
        }
        updateSection(section);
    }, [savedEnabled, updateSection]);

    const handleSubmit = useCallback(() => {
        saveAgentSoundEnabled(userId, draftEnabled);
        setSavedEnabled(draftEnabled);
        updateSection('');
    }, [draftEnabled, updateSection, userId]);

    const handleCancel = useCallback(() => {
        setDraftEnabled(savedEnabled);
        updateSection('');
    }, [savedEnabled, updateSection]);

    const inputs = [
        <fieldset key='agentChimesOption'>
            <legend className='form-legend hidden-label'>
                <FormattedMessage
                    id='user.settings.notifications.agentChimes.title'
                    defaultMessage='Agent status chimes'
                />
            </legend>
            <div className='radio'>
                <label>
                    <input
                        id='agentChimesOn'
                        type='radio'
                        name='agentChimes'
                        checked={draftEnabled}
                        onChange={() => setDraftEnabled(true)}
                        data-testid='agent-chimes-radio-on'
                    />
                    <FormattedMessage
                        id='user.settings.notifications.on'
                        defaultMessage='On'
                    />
                </label>
            </div>
            <div className='radio'>
                <label>
                    <input
                        id='agentChimesOff'
                        type='radio'
                        name='agentChimes'
                        checked={!draftEnabled}
                        onChange={() => setDraftEnabled(false)}
                        data-testid='agent-chimes-radio-off'
                    />
                    <FormattedMessage
                        id='user.settings.notifications.off'
                        defaultMessage='Off'
                    />
                </label>
            </div>
            <div className='mt-3'>
                <FormattedMessage
                    id='user.settings.notifications.agentChimes.description'
                    defaultMessage='Play a subtle chime when an AI agent finishes a background run or waits for your approval.'
                />
            </div>
        </fieldset>,
    ];

    const describe = savedEnabled ? (
        <FormattedMessage
            id='user.settings.notifications.on'
            defaultMessage='On'
        />
    ) : (
        <FormattedMessage
            id='user.settings.notifications.off'
            defaultMessage='Off'
        />
    );

    const title = (
        <FormattedMessage
            id='user.settings.notifications.agentChimes.title'
            defaultMessage='Agent status chimes'
        />
    );

    return (
        <SettingItem
            active={active}
            areAllSectionsInactive={areAllSectionsInactive}
            title={title}
            describe={describe}
            section={SECTION_ID}
            updateSection={handleUpdateSection}
            max={
                <SettingItemMax
                    title={title}
                    inputs={inputs}
                    submit={handleSubmit}
                    saving={false}
                    updateSection={handleCancel}
                />
            }
        />
    );
};

export default AgentChimesSetting;
