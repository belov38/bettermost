// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {FormattedMessage} from 'react-intl';

import type {AgentSettingsModalIntent, AgentSettingsModalTab} from '@mattermost/types/agent_harness';

import {AgentSettingsContent} from 'components/agent_harness/environment_modal/agent_environment_modal';

import SettingDesktopHeader from '../headers/setting_desktop_header';
import SettingMobileHeader from '../headers/setting_mobile_header';

import './agent_settings.scss';

export type Props = {
    closeModal: () => void;
    collapseModal: () => void;
    initialSection?: AgentSettingsModalTab;
    focusProviderId?: string;
    intent?: AgentSettingsModalIntent;
};

const AgentSettingsTab: React.FC<Props> = ({
    closeModal,
    collapseModal,
    initialSection = 'providers',
    focusProviderId,
    intent = 'details',
}) => {
    const title = (
        <FormattedMessage
            id='user.settings.modal.aiAgents'
            defaultMessage='AI Agents'
        />
    );

    return (
        <div
            id='aiAgentsSettings'
            className='AgentSettingsTab'
            data-testid='user-settings-ai-agents-tab'
        >
            <SettingMobileHeader
                closeModal={closeModal}
                collapseModal={collapseModal}
                text={title}
            />
            <div className='user-settings AgentSettingsTab__inner'>
                <SettingDesktopHeader text={title}/>
                <div className='divider-dark first'/>
                <AgentSettingsContent
                    embedded={true}
                    initialTab={initialSection}
                    focusProviderId={focusProviderId}
                    intent={intent}
                />
            </div>
        </div>
    );
};

export default AgentSettingsTab;
