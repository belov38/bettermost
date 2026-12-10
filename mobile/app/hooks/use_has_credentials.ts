// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import {useEffect, useState} from 'react';

import {getAllServerCredentials} from '@init/credentials';
import {logError} from '@utils/log';
import {isServerBlockedByManagedConfig} from '@utils/server/managed_config';

export function useHasCredentials(): boolean | null {
    const [hasCredentials, setHasCredentials] = useState<boolean | null>(null);
    const managedConfig = useManagedConfig<ManagedConfig>();

    useEffect(() => {
        let mounted = true;
        async function checkAuth() {
            try {
                const credentials = await getAllServerCredentials();
                const allowedCredentials = credentials.filter(
                    (credential) => !isServerBlockedByManagedConfig(credential.serverUrl, managedConfig, {requireResolvedSchemeMatch: true}),
                );
                if (mounted) {
                    setHasCredentials(allowedCredentials.length > 0);
                }
            } catch (error) {
                logError('[useHasCredentials]', error);
                if (mounted) {
                    setHasCredentials(false);
                }
            }
        }
        checkAuth();
        return () => {
            mounted = false;
        };
    }, [managedConfig]);

    return hasCredentials;
}
