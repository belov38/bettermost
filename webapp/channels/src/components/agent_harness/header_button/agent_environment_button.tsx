// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type JSX} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {RobotHappyIcon} from '@mattermost/compass-icons/components';
import {Icon} from '@mattermost/compass-ui/components/icon';
import {IconButton} from '@mattermost/compass-ui/components/icon-button';
import {WithTooltip} from '@mattermost/shared/components/tooltip';

import {openModal} from 'actions/views/modals';
import {getAgentEnvironment, isAgentHarnessEnabled} from 'selectors/views/agent_harness';

import AgentEnvironmentModal from 'components/agent_harness/environment_modal/agent_environment_modal';

import {ModalIdentifiers} from 'utils/constants';

import './agent_environment_button.scss';

const AgentEnvironmentButton = (): JSX.Element | null => {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const enabled = useSelector(isAgentHarnessEnabled);
    const environment = useSelector(getAgentEnvironment);

    if (!enabled) {
        return null;
    }

    const handleClick = () => {
        dispatch(openModal({
            modalId: ModalIdentifiers.AGENT_ENVIRONMENT,
            dialogType: AgentEnvironmentModal,
            dialogProps: {},
        }));
    };

    return (
        <span
            className='AgentEnvironmentButton'
            data-testid='agent-environment-header-button'
        >
            <WithTooltip
                title={
                    <FormattedMessage
                        id='global_header.agentEnvironment'
                        defaultMessage='AI Agent Environment'
                    />
                }
                forcedPlacement='bottom'
            >
                <IconButton
                    style='inverted'
                    size='small'
                    padding='compact'
                    icon={<Icon glyph={<RobotHappyIcon/>}/>}
                    onClick={handleClick}
                    aria-haspopup='dialog'
                    aria-label={formatMessage({
                        id: 'global_header.agentEnvironment',
                        defaultMessage: 'AI Agent Environment',
                    })}
                />
            </WithTooltip>
            {environment?.status && (
                <span
                    className={`AgentEnvironmentButton__dot AgentEnvironmentButton__dot--${environment.status}`}
                    aria-hidden='true'
                />
            )}
        </span>
    );
};

export default AgentEnvironmentButton;
