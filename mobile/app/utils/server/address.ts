// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm from '@mattermost/react-native-emm';
import Clipboard from '@react-native-clipboard/clipboard';
import {defineMessages, type IntlShape} from 'react-intl';

import {SNACK_BAR_TYPE} from '@constants/snack_bar';
import DatabaseManager from '@database/manager';
import {getConfigValue} from '@queries/servers/system';
import {showSnackBar} from '@utils/snack_bar';
import {stripTrailingSlashes} from '@utils/url';

import {parseServerQrPayload} from './qr_scanner';

const messages = defineMessages({
    copied: {id: 'servers.address.copied', defaultMessage: 'Server address copied'},
    failed: {id: 'servers.address.copy_failed', defaultMessage: 'Couldn’t copy the server address'},
});

// Keep the actual protocol, port and installation subpath. A sign-in link is
// never a server address, even if the caller supplies an expired or invalid token.
export function getCopyableServerAddress(value?: string) {
    const base = stripTrailingSlashes((value || '').trim().split(/[?#]/, 1)[0]);
    if (!/^https?:\/\//i.test(base)) {
        return undefined;
    }
    const parsed = parseServerQrPayload(base);
    if (parsed.type !== 'server') {
        return undefined;
    }
    return parsed.serverUrl;
}

export async function copyServerAddress(serverUrl: string, intl: IntlShape) {
    let address: string | undefined;
    try {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        address = getCopyableServerAddress(await getConfigValue(database, 'SiteURL'));
    } catch {
        // Signed-out servers may not have a database. Use their saved address.
    }
    address ||= getCopyableServerAddress(serverUrl);

    // Managed policy may change while the public site address is loading.
    if (Emm.getManagedConfig<ManagedConfig>()?.copyAndPasteProtection === 'true') {
        return;
    }

    if (address) {
        try {
            Clipboard.setString(address);
            showSnackBar({barType: SNACK_BAR_TYPE.LINK_COPIED, customMessage: intl.formatMessage(messages.copied)});
            return;
        } catch {
            // Keep the address and any platform error out of logs and messages.
        }
    }
    showSnackBar({barType: SNACK_BAR_TYPE.LINK_COPIED, type: 'error', customMessage: intl.formatMessage(messages.failed)});
}
