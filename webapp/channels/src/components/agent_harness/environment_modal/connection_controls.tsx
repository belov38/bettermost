// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useId, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {ChevronDownIcon, ChevronRightIcon} from '@mattermost/compass-icons/components';
import {GenericModal} from '@mattermost/components';

export function AdminInstructions({children}: {children: React.ReactNode}) {
    const [open, setOpen] = useState(false);
    return (
        <div className='AgentSettings__adminInstructions'>
            <button
                type='button'
                className='AgentSettings__disclosureTrigger'
                aria-expanded={open}
                onClick={() => setOpen(!open)}
            >
                {open ? <ChevronDownIcon size={15}/> : <ChevronRightIcon size={15}/>}
                <FormattedMessage
                    id='agent_harness.provider_setup.admin_instructions'
                    defaultMessage='Instructions for administrators'
                    description='Optional terminal setup for an agent account'
                />
            </button>
            {open && children}
        </div>
    );
}

type RemoveAccessProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
    target: string;
    secret?: boolean;
    onConfirm: () => void;
};

export function RemoveAccessButton({target, secret = false, onConfirm, ...button}: RemoveAccessProps) {
    const {formatMessage} = useIntl();
    const [confirming, setConfirming] = useState(false);
    const titleId = useId();
    const close = () => setConfirming(false);
    return (
        <>
            <button
                {...button}
                type='button'
                aria-haspopup='dialog'
                onClick={() => setConfirming(true)}
            />
            {confirming && (
                <GenericModal
                    compassDesign={true}
                    destructive={true}
                    autoFocusConfirmButton={false}
                    onHide={close}
                    handleCancel={close}
                    isConfirmDisabled={button.disabled}
                    modalHeaderTextId={titleId}
                    ariaLabelledby={titleId}
                    modalHeaderText={secret ? formatMessage({
                        id: 'agent_harness.secrets.remove_title',
                        defaultMessage: 'Remove {name}?',
                        description: 'Ask before deleting a named credential from the agent workspace',
                    }, {name: target}) : formatMessage({
                        id: 'agent_harness.provider_auth.disconnect_title',
                        defaultMessage: 'Disconnect {name}?',
                        description: 'Ask before removing an account used by the agent',
                    }, {name: target})}
                    confirmButtonText={secret ? formatMessage({id: 'agent_harness.secrets.delete', defaultMessage: 'Remove'}) : formatMessage({
                        id: 'agent_harness.provider_auth.disconnect',
                        defaultMessage: 'Disconnect',
                        description: 'Confirm removing the agent connection',
                    })}
                    handleConfirm={() => {
                        close();
                        if (!button.disabled) {
                            onConfirm();
                        }
                    }}
                >
                    {secret ? (
                        <FormattedMessage
                            id='agent_harness.secrets.remove_warning'
                            defaultMessage='Tasks that rely on this key may stop working. To restore access, you will need to add the key again.'
                            description='Explain the consequence of removing a write-only key'
                        />
                    ) : (
                        <FormattedMessage
                            id='agent_harness.provider_auth.disconnect_warning'
                            defaultMessage='Chats and scheduled tasks that use this account may stop working until you reconnect it.'
                            description='Consequence of signing out of an account used by an agent'
                        />
                    )}
                </GenericModal>
            )}
        </>
    );
}
