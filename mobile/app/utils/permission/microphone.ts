// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Alert, Linking, Platform} from 'react-native';
import Permissions from 'react-native-permissions';

import type {IntlShape} from 'react-intl';

export async function requestMicrophonePermission(intl: IntlShape): Promise<boolean> {
    const permission = Platform.select({
        ios: Permissions.PERMISSIONS.IOS.MICROPHONE,
        default: Permissions.PERMISSIONS.ANDROID.RECORD_AUDIO,
    });

    const status = await Permissions.check(permission);
    if (status === Permissions.RESULTS.GRANTED || status === Permissions.RESULTS.LIMITED) {
        return true;
    }

    if (status === Permissions.RESULTS.DENIED || status === Permissions.RESULTS.UNAVAILABLE) {
        const requested = await Permissions.request(permission);
        if (requested === Permissions.RESULTS.GRANTED || requested === Permissions.RESULTS.LIMITED) {
            return true;
        }
        if (requested !== Permissions.RESULTS.BLOCKED) {
            return false;
        }
    }

    Alert.alert(
        intl.formatMessage({
            id: 'mobile.microphone_permission_denied_title',
            defaultMessage: 'Microphone Access Required',
        }),
        intl.formatMessage({
            id: 'mobile.microphone_permission_denied_description',
            defaultMessage: 'Allow microphone access in Settings to record voice messages.',
        }),
        [
            {
                text: intl.formatMessage({
                    id: 'mobile.permission_denied_dismiss',
                    defaultMessage: "Don't Allow",
                }),
                style: 'cancel',
            },
            {
                text: intl.formatMessage({
                    id: 'mobile.permission_denied_retry',
                    defaultMessage: 'Settings',
                }),
                onPress: () => Linking.openSettings(),
            },
        ],
    );

    return false;
}
