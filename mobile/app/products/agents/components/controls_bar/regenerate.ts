// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useLayoutEffect, useSyncExternalStore} from 'react';
import {type IntlShape, useIntl} from 'react-intl';
import {Alert} from 'react-native';

import {useServerUrl} from '@context/server';
import {usePreventDoubleTap} from '@hooks/utils';
import {dismissBottomSheet} from '@screens/navigation';

export function confirmRegenerate(intl: IntlShape, onRegenerate: () => void) {
    Alert.alert(
        intl.formatMessage({
            id: 'agents.regenerate.confirm_title',
            defaultMessage: 'Regenerate Response',
        }),
        intl.formatMessage({
            id: 'agents.regenerate.confirm_message',
            defaultMessage: 'This will clear the current response and generate a new one. Continue?',
        }),
        [
            {
                text: intl.formatMessage({
                    id: 'agents.regenerate.cancel',
                    defaultMessage: 'Cancel',
                }),
                style: 'cancel',
            },
            {
                text: intl.formatMessage({
                    id: 'agents.regenerate.confirm',
                    defaultMessage: 'Regenerate',
                }),
                onPress: onRegenerate,
                style: 'destructive',
            },
        ],
    );
}

// The options sheet is a separate route. Keep callbacks with the mounted responses,
// so the menu follows their existing permission, content and streaming checks.
type Action = () => void;
const actions = new Map<string, Set<Action>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function actionKey(serverUrl: string, postId: string, userId?: string) {
    return JSON.stringify([serverUrl, postId, userId]);
}

export function useRegisterRegenerate(postId: string, userId: string | undefined, action?: Action) {
    const serverUrl = useServerUrl();
    useLayoutEffect(() => {
        if (!action || !userId) {
            return undefined;
        }
        const key = actionKey(serverUrl, postId, userId);
        const entries = actions.get(key) ?? new Set<Action>();
        entries.add(action);
        actions.set(key, entries);
        listeners.forEach((notify) => notify());
        return () => {
            entries.delete(action);
            if (!entries.size) {
                actions.delete(key);
            }
            listeners.forEach((notify) => notify());
        };
    }, [action, postId, serverUrl, userId]);
}

export function useRegenerateOption(serverUrl: string, postId: string, userId?: string) {
    const intl = useIntl();
    const key = actionKey(serverUrl, postId, userId);
    const current = () => actions.get(key)?.values().next().value;
    const action = useSyncExternalStore(subscribe, current);
    const onPress = usePreventDoubleTap(async () => {
        await dismissBottomSheet();
        if (action && current() === action) {
            confirmRegenerate(intl, () => {
                if (current() === action) {
                    action();
                }
            });
        }
    });
    return action ? onPress : undefined;
}
