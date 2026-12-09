// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {NativeEventEmitter, NativeModules, Platform, type EmitterSubscription} from 'react-native';

export type AndroidPushTokenEvent = {
    provider: string;
    deviceToken: string;
};

type AndroidPushProviderNativeModule = {
    register: () => Promise<AndroidPushTokenEvent | null>;
    getActiveProvider: () => Promise<string | null>;
    addListener: (eventName: string) => void;
    removeListeners: (count: number) => void;
};

export const ANDROID_PUSH_TOKEN_UPDATED_EVENT = 'AndroidPushTokenUpdated';

function getNativeModule(): AndroidPushProviderNativeModule | undefined {
    if (Platform.OS !== 'android') {
        return undefined;
    }
    return NativeModules.AndroidPushProvider as AndroidPushProviderNativeModule | undefined;
}

export function isAndroidPushProviderAvailable(): boolean {
    const mod = getNativeModule();
    return Boolean(mod && typeof mod.register === 'function');
}

export async function registerAndroidPushChannel(): Promise<AndroidPushTokenEvent | null> {
    const mod = getNativeModule();
    if (!mod || typeof mod.register !== 'function') {
        return null;
    }
    return mod.register();
}

export function subscribeAndroidPushTokenUpdates(
    listener: (event: AndroidPushTokenEvent) => void,
): EmitterSubscription | undefined {
    const mod = getNativeModule();
    if (!mod) {
        return undefined;
    }
    const emitter = new NativeEventEmitter(mod);
    return emitter.addListener(ANDROID_PUSH_TOKEN_UPDATED_EVENT, listener);
}
