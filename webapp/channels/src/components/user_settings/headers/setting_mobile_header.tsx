// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {ReactNode} from 'react';
import React from 'react';
import {useIntl} from 'react-intl';

import {ChevronLeftIcon} from '@mattermost/compass-icons/components';

type Props = {
    text: ReactNode;
    closeModal: () => void;
    collapseModal: () => void;
};
const SettingMobileHeader = ({
    text,
    closeModal,
    collapseModal,
}: Props) => {
    const intl = useIntl();

    return (
        <div className='modal-header'>
            <button
                id='closeButton'
                type='button'
                className='close'
                data-dismiss='modal'
                onClick={closeModal}
            >
                <span aria-hidden='true'>{'×'}</span>
            </button>
            <h4 className='modal-title'>
                <button
                    type='button'
                    className='style--none modal-back'
                    onClick={collapseModal}
                    aria-label={intl.formatMessage({
                        id: 'user.settings.modal.back_to_settings',
                        defaultMessage: 'Back to settings',
                    })}
                >
                    <ChevronLeftIcon
                        size={20}
                        aria-hidden='true'
                    />
                </button>
                {text}
            </h4>
        </div>
    );
};

export default SettingMobileHeader;
