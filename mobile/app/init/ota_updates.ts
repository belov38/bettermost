// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import * as Updates from 'expo-updates';
import {AppState, type AppStateStatus, type NativeEventSubscription} from 'react-native';

import {logDebug, logInfo, logWarning} from '@utils/log';

const FOREGROUND_CHECK_INTERVAL_MS = 15 * 60 * 1000;

export type OtaCheckStatus = 'disabled' | 'up-to-date' | 'downloaded' | 'error';

class OtaUpdatesSingleton {
    private appStateSubscription: NativeEventSubscription | undefined;
    private previousAppState: AppStateStatus = AppState.currentState;
    private lastCheckAt = 0;
    private inFlight: Promise<OtaCheckStatus> | null = null;

    init() {
        if (!this.isSupported()) {
            return;
        }
        if (this.appStateSubscription) {
            return;
        }
        this.previousAppState = AppState.currentState;
        this.appStateSubscription = AppState.addEventListener('change', this.onAppStateChange);
        logDebug('[OTA] Foreground update checker initialized', {
            channel: Updates.channel,
            updateId: Updates.updateId,
            runtimeVersion: Updates.runtimeVersion,
            isEmbeddedLaunch: Updates.isEmbeddedLaunch,
        });
    }

    cleanup() {
        this.appStateSubscription?.remove();
        this.appStateSubscription = undefined;
        this.lastCheckAt = 0;
        this.inFlight = null;
    }

    isSupported(): boolean {
        return Boolean(Updates.isEnabled);
    }

    private onAppStateChange = (nextState: AppStateStatus) => {
        const wasInactive = this.previousAppState !== 'active';
        this.previousAppState = nextState;
        if (!wasInactive || nextState !== 'active') {
            return;
        }
        const now = Date.now();
        if (now - this.lastCheckAt < FOREGROUND_CHECK_INTERVAL_MS) {
            return;
        }
        this.checkAndFetchUpdate();
    };

    checkAndFetchUpdate = (): Promise<OtaCheckStatus> => {
        if (!this.isSupported()) {
            return Promise.resolve('disabled');
        }
        if (this.inFlight) {
            return this.inFlight;
        }
        this.lastCheckAt = Date.now();
        const run = this.performCheck().finally(() => {
            if (this.inFlight === run) {
                this.inFlight = null;
            }
        });
        this.inFlight = run;
        return run;
    };

    private async performCheck(): Promise<OtaCheckStatus> {
        try {
            const check = await Updates.checkForUpdateAsync();
            if (!check.isAvailable) {
                return 'up-to-date';
            }
            const fetched = await Updates.fetchUpdateAsync();
            if (fetched.isNew) {
                logInfo('[OTA] Downloaded update; ready to apply on restart', fetched.manifest?.id ?? '');
                return 'downloaded';
            }
            return 'up-to-date';
        } catch (error) {
            logWarning('[OTA] Update check failed', error);
            return 'error';
        }
    }
}

export default new OtaUpdatesSingleton();
