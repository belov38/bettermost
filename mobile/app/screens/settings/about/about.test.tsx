// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Clipboard from '@react-native-clipboard/clipboard';
import {fireEvent, waitFor} from '@testing-library/react-native';
import * as Updates from 'expo-updates';
import React from 'react';

import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import About from './about';

describe('About server version', () => {
    it.each([
        {locale: 'en', build: '', version: '12.2.0', label: 'Server Version:'},
        {locale: 'ru', build: ' ', version: '12.2.0', label: 'Версия сервера:'},
        {locale: 'ru', build: '12.2.0', version: '12.2.0', label: 'Версия сервера:'},
        {locale: 'en', build: '52', version: '12.2.0 (Build 52)', label: 'Server Version:'},
        {locale: 'ru', build: '52', version: '12.2.0 (сборка 52)', label: 'Версия сервера:'},
    ])('should display and copy "$label $version" for build "$build"', ({locale, build, version, label}) => {
        const config = {BuildNumber: build, Version: '12.2.0', SQLDriverName: 'postgres', SchemaVersion: '1', SiteName: 'Bettermost'} as ClientConfig;
        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(<About config={config}/>, {locale});

        expect(getByTestId('about.server_version.value')).toHaveTextContent(version, {exact: true});
        expect(queryByTestId('about.ota_update.value')).toBeNull();
        fireEvent.press(getByTestId('about.copy_info'));
        expect(Clipboard.setString).toHaveBeenLastCalledWith(expect.stringContaining(`\n${label} ${version}\n`));
    });
});

describe('About OTA updates', () => {
    const config = {BuildNumber: '1', Version: '12.2.0', SQLDriverName: 'postgres', SchemaVersion: '1', SiteName: 'Bettermost'} as ClientConfig;

    afterEach(() => {
        Object.defineProperty(Updates, 'isEnabled', {value: false, configurable: true});
        Object.defineProperty(Updates, 'channel', {value: null, configurable: true});
        Object.defineProperty(Updates, 'updateId', {value: null, configurable: true});
        Object.defineProperty(Updates, 'isEmbeddedLaunch', {value: true, configurable: true});
        jest.mocked(Updates.useUpdates).mockReturnValue({
            currentlyRunning: {
                updateId: undefined,
                channel: undefined,
                createdAt: undefined,
                isEmbeddedLaunch: true,
                isEmergencyLaunch: false,
                runtimeVersion: undefined,
            },
            isUpdateAvailable: false,
            isUpdatePending: false,
            isChecking: false,
            isDownloading: false,
        } as ReturnType<typeof Updates.useUpdates>);
        jest.clearAllMocks();
    });

    it('shows OTA update info, checks for updates, and switches to restart when downloaded', async () => {
        Object.defineProperty(Updates, 'isEnabled', {value: true, configurable: true});
        Object.defineProperty(Updates, 'channel', {value: 'nightly', configurable: true});
        Object.defineProperty(Updates, 'updateId', {value: 'abcdef12-3456-7890-abcd-ef1234567890', configurable: true});
        Object.defineProperty(Updates, 'isEmbeddedLaunch', {value: false, configurable: true});
        jest.mocked(Updates.useUpdates).mockReturnValue({
            currentlyRunning: {
                updateId: 'abcdef12-3456-7890-abcd-ef1234567890',
                channel: 'nightly',
                createdAt: undefined,
                isEmbeddedLaunch: false,
                isEmergencyLaunch: false,
                runtimeVersion: '1234567890',
            },
            isUpdateAvailable: false,
            isUpdatePending: false,
            isChecking: false,
            isDownloading: false,
        } as ReturnType<typeof Updates.useUpdates>);
        jest.mocked(Updates.checkForUpdateAsync).mockResolvedValueOnce({isAvailable: true} as Updates.UpdateCheckResult);
        jest.mocked(Updates.fetchUpdateAsync).mockResolvedValueOnce({
            isNew: true,
            isRollBackToEmbedded: false,
            manifest: {id: 'new-update'} as Updates.Manifest,
        });

        const {getByTestId} = renderWithIntlAndTheme(<About config={config}/>, {locale: 'en'});

        expect(getByTestId('about.ota_update.value')).toHaveTextContent('nightly · abcdef12', {exact: true});
        fireEvent.press(getByTestId('about.copy_info'));
        expect(Clipboard.setString).toHaveBeenLastCalledWith(expect.stringContaining('\nOTA Update: nightly · abcdef12'));

        fireEvent.press(getByTestId('about.ota_check'));
        await waitFor(() => {
            expect(getByTestId('about.ota_restart')).toBeTruthy();
        });

        fireEvent.press(getByTestId('about.ota_restart'));
        expect(Updates.reloadAsync).toHaveBeenCalledTimes(1);
    });

    it('shows restart error message if reloadAsync rejects while an update is pending', async () => {
        Object.defineProperty(Updates, 'isEnabled', {value: true, configurable: true});
        jest.mocked(Updates.useUpdates).mockReturnValue({
            currentlyRunning: {
                updateId: undefined,
                channel: 'nightly',
                createdAt: undefined,
                isEmbeddedLaunch: true,
                isEmergencyLaunch: false,
                runtimeVersion: '1234567890',
            },
            isUpdateAvailable: false,
            isUpdatePending: true,
            isChecking: false,
            isDownloading: false,
        } as ReturnType<typeof Updates.useUpdates>);
        jest.mocked(Updates.reloadAsync).mockRejectedValueOnce(new Error('reload failed'));

        const {getByTestId} = renderWithIntlAndTheme(<About config={config}/>, {locale: 'en'});

        fireEvent.press(getByTestId('about.ota_restart'));
        await waitFor(() => {
            expect(getByTestId('about.ota_status')).toHaveTextContent("Couldn't restart automatically. Please close and reopen the app.");
        });
    });
});
