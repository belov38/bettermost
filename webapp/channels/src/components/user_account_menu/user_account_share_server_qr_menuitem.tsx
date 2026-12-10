// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {FormattedMessage} from 'react-intl';
import {useDispatch} from 'react-redux';

import {ShareVariantOutlineIcon} from '@mattermost/compass-icons/components';

import {openModal} from 'actions/views/modals';

import * as Menu from 'components/menu';
import ServerQRModal from 'components/server_qr_modal';

import {ModalIdentifiers} from 'utils/constants';

export default function UserAccountShareServerQRMenuItem() {
    const dispatch = useDispatch();

    function handleClick() {
        dispatch(openModal({
            modalId: ModalIdentifiers.SERVER_QR,
            dialogType: ServerQRModal,
        }));
    }

    return (
        <Menu.Item
            leadingElement={
                <ShareVariantOutlineIcon
                    size={18}
                    aria-hidden='true'
                />
            }
            labels={
                <FormattedMessage
                    id='userAccountMenu.shareServerQRMenuItem.label'
                    defaultMessage='Share server QR'
                />
            }
            aria-haspopup={true}
            onClick={handleClick}
        />
    );
}
