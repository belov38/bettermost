// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useIntl} from 'react-intl';

import {useTheme} from '@context/theme';
import {getModalHeaderOptions, useNavigationHeader} from '@hooks/navigation_header';
import {usePropsFromParams} from '@hooks/props_from_params';
import {navigateBack} from '@screens/navigation';
import ShareServerQrScreen, {type ShareServerQrProps} from '@screens/share_server_qr';

export default function ShareServerQrRoute() {
    const intl = useIntl();
    const theme = useTheme();
    const props = usePropsFromParams<ShareServerQrProps>();

    useNavigationHeader({
        showWhenPushed: true,
        headerOptions: {
            headerTitle: intl.formatMessage({id: 'share_server_qr.title', defaultMessage: 'Share server QR'}),
            ...getModalHeaderOptions(theme, navigateBack, 'close.share_server_qr.button'),
        },
    });

    return (<ShareServerQrScreen {...props}/>);
}
