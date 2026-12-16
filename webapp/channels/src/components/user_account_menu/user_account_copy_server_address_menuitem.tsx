// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch} from 'react-redux';

import {LinkVariantIcon} from '@mattermost/compass-icons/components';

import {closeModal, openModal} from 'actions/views/modals';

import InfoToast from 'components/info_toast/info_toast';
import * as Menu from 'components/menu';

import {ModalIdentifiers} from 'utils/constants';
import {writeTextToClipboard} from 'utils/write_text_to_clipboard';

export default function UserAccountCopyServerAddressMenuItem({address}: {address: string}) {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();

    async function handleClick() {
        const copied = await writeTextToClipboard(address);
        const message = copied ? formatMessage({
            id: 'userAccountMenu.copyServerAddress.success',
            defaultMessage: 'Server address copied',
            description: 'Confirmation that the server URL was copied without any personal sign-in credentials',
        }) : formatMessage({
            id: 'userAccountMenu.copyServerAddress.failure',
            defaultMessage: 'Could not copy. The server address is {address}',
            description: 'Fallback when the clipboard is inaccessible',
        }, {address});

        dispatch(openModal({
            modalId: ModalIdentifiers.INFO_TOAST,
            dialogType: InfoToast,
            dialogProps: {
                content: {message},
                onExited: () => dispatch(closeModal(ModalIdentifiers.INFO_TOAST)),
            },
        }));
    }

    return (
        <Menu.Item
            leadingElement={
                <LinkVariantIcon
                    size={18}
                    aria-hidden='true'
                />
            }
            labels={
                <FormattedMessage
                    id='userAccountMenu.copyServerAddress.label'
                    defaultMessage='Copy server address'
                    description='Copy only the server address for use on another device'
                />
            }
            onClick={handleClick}
        />
    );
}
