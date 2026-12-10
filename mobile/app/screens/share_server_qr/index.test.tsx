// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import Clipboard from '@react-native-clipboard/clipboard';
import React from 'react';
import {Platform} from 'react-native';
import Share from 'react-native-share';

import * as ClientConstants from '@client/rest/constants';
import {Preferences, Screens} from '@constants';
import {SNACK_BAR_TYPE} from '@constants/snack_bar';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getConfigValue} from '@queries/servers/system';
import {fireEvent, renderWithIntl, waitFor} from '@test/intl-test-helper';
import {showSnackBar} from '@utils/snack_bar';

import ShareServerQr, {buildServerQrUrl, buildServerShareLink} from './index';

jest.mock('react-native-share', () => ({
    __esModule: true,
    default: {
        open: jest.fn(),
    },
}));

jest.mock('@react-native-clipboard/clipboard', () => ({
    __esModule: true,
    default: {
        setString: jest.fn(),
    },
}));

jest.mock('@managers/network_manager', () => ({
    __esModule: true,
    default: {
        getClient: jest.fn(),
    },
}));

jest.mock('@queries/servers/system', () => ({
    getConfigValue: jest.fn(),
}));

jest.mock('@utils/snack_bar', () => ({
    showSnackBar: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
}));

jest.mock('@mattermost/react-native-emm', () => ({
    useManagedConfig: jest.fn(),
}));

jest.mock('expo-image', () => {
    const ReactLib = require('react');
    const {View} = require('react-native');
    return {
        Image: (props: Record<string, unknown>) => ReactLib.createElement(View, props),
    };
});

describe('ShareServerQr URL builders', () => {
    it('builds QR endpoint URLs for landing and app modes', () => {
        expect(buildServerQrUrl('https://chat.example.com/', 'landing')).toBe('https://chat.example.com/api/v4/server_qr?mode=landing&format=png');
        expect(buildServerQrUrl('https://chat.example.com/subpath/', 'app')).toBe('https://chat.example.com/subpath/api/v4/server_qr?mode=app&format=png');
    });

    it('builds share links for landing and app modes', () => {
        expect(buildServerShareLink('https://chat.example.com/', 'landing')).toBe('https://chat.example.com/landing');
        expect(buildServerShareLink('https://chat.example.com/subpath/', 'app')).toBe('bettermost://chat.example.com/subpath');
    });
});

describe('ShareServerQr screen', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(useManagedConfig).mockReturnValue({});
        jest.mocked(Share.open).mockResolvedValue({success: true} as Awaited<ReturnType<typeof Share.open>>);
        jest.mocked(NetworkManager.getClient).mockImplementation(() => {
            throw new Error('no client');
        });
        jest.mocked(getConfigValue).mockResolvedValue(undefined);
    });

    it('renders server details and universal link QR code inside a white card by default', () => {
        const {getByTestId, getByText} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com/'
                theme={Preferences.THEMES.onyx}
            />,
        );

        expect(getByTestId('share_server_qr.display_name').props.children).toBe('Acme Chat');
        expect(getByTestId('share_server_qr.server_url').props.children).toBe('chat.example.com');
        expect(getByTestId('share_server_qr.card').props.style).toEqual(expect.objectContaining({
            backgroundColor: '#FFFFFF',
        }));

        const image = getByTestId('share_server_qr.image');
        expect(image.props.accessible).toBe(true);
        expect(image.props.accessibilityRole).toBe('image');
        expect(image.props.accessibilityLabel).toBe('QR code to connect to Acme Chat');
        expect(image.props.source).toEqual({
            uri: 'https://chat.example.com/api/v4/server_qr?mode=landing&format=png',
            headers: undefined,
        });
        expect(getByText('https://chat.example.com/landing')).toBeTruthy();
        expect(getByTestId('share_server_qr.loading')).toBeTruthy();

        fireEvent(image, 'load');
        expect(() => getByTestId('share_server_qr.loading')).toThrow();
    });

    it('toggles between Universal link and App link modes', () => {
        const {getByTestId, getByText} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com/subpath'
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('share_server_qr.mode.app'));

        const image = getByTestId('share_server_qr.image');
        expect(image.props.source).toEqual({
            uri: 'https://chat.example.com/subpath/api/v4/server_qr?mode=app&format=png',
            headers: undefined,
        });
        expect(getByText('bettermost://chat.example.com/subpath')).toBeTruthy();

        fireEvent.press(getByTestId('share_server_qr.mode.landing'));
        expect(getByTestId('share_server_qr.image').props.source.uri).toBe('https://chat.example.com/subpath/api/v4/server_qr?mode=landing&format=png');
    });

    it('shows graceful fallback when QR image fails to load and allows retrying', () => {
        const {getByTestId, getByText, queryByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Legacy Server'
                serverUrl='https://legacy.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent(getByTestId('share_server_qr.image'), 'error');

        expect(getByTestId('share_server_qr.error')).toBeTruthy();
        expect(getByText('QR code unavailable')).toBeTruthy();
        expect(queryByTestId('share_server_qr.card')).toBeNull();
        expect(getByTestId('share_server_qr.share_link.button')).toBeTruthy();
        expect(getByTestId('share_server_qr.copy_url.button')).toBeTruthy();

        fireEvent.press(getByTestId('share_server_qr.retry.button'));
        expect(queryByTestId('share_server_qr.error')).toBeNull();
        expect(getByTestId('share_server_qr.image')).toBeTruthy();
    });

    it('shares the active link when Share link is pressed', async () => {
        const {getByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('share_server_qr.share_link.button'));

        await waitFor(() => {
            expect(Share.open).toHaveBeenCalledTimes(1);
        });
        expect(JSON.stringify(jest.mocked(Share.open).mock.calls[0][0])).toContain('https://chat.example.com/landing');
    });

    it('falls back to sharing the base server URL when QR failed to load', async () => {
        const {getByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent(getByTestId('share_server_qr.image'), 'error');
        fireEvent.press(getByTestId('share_server_qr.share_link.button'));

        await waitFor(() => {
            expect(Share.open).toHaveBeenCalledTimes(1);
        });
        const fallbackPayload = JSON.stringify(jest.mocked(Share.open).mock.calls[0][0]);
        expect(fallbackPayload).toContain('https://chat.example.com');
        expect(fallbackPayload).not.toContain('/landing');
    });

    it('copies server URL to clipboard and shows snackbar', () => {
        const {getByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com/'
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('share_server_qr.copy_url.button'));

        expect(Clipboard.setString).toHaveBeenCalledWith('https://chat.example.com');
        expect(showSnackBar).toHaveBeenCalledWith({
            barType: SNACK_BAR_TYPE.LINK_COPIED,
            sourceScreen: Screens.SHARE_SERVER_QR,
        });
    });

    it('hides copy button when EMM copyAndPasteProtection is enabled', () => {
        jest.mocked(useManagedConfig).mockReturnValue({copyAndPasteProtection: 'true'});

        const {queryByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(queryByTestId('share_server_qr.copy_url.button')).toBeNull();
    });

    it('excludes CopyToPasteboard on iOS Share Sheet when EMM copyAndPasteProtection is enabled', async () => {
        const originalOS = Platform.OS;
        Platform.OS = 'ios';
        jest.mocked(useManagedConfig).mockReturnValue({copyAndPasteProtection: 'true'});

        const {getByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('share_server_qr.share_link.button'));

        await waitFor(() => {
            expect(Share.open).toHaveBeenCalledTimes(1);
        });
        const shareOptions = jest.mocked(Share.open).mock.calls[0][0] as Record<string, unknown>;
        expect(shareOptions.excludedActivityTypes).toEqual(['com.apple.UIKit.activity.CopyToPasteboard']);
        const sources = shareOptions.activityItemSources as Array<{item: Record<string, unknown>}>;
        expect(sources[0].item.copyToPasteBoard).toBeUndefined();
        Platform.OS = originalOS;
    });

    it('does not duplicate the URL inside Android Share message', async () => {
        const originalSelect = Platform.select;
        Platform.select = ((spec: Record<string, unknown>) => spec.android ?? spec.default) as typeof Platform.select;
        try {
            const {getByTestId} = renderWithIntl(
                <ShareServerQr
                    displayName='Acme Chat'
                    serverUrl='https://chat.example.com'
                    theme={Preferences.THEMES.denim}
                />,
            );

            fireEvent.press(getByTestId('share_server_qr.share_link.button'));

            await waitFor(() => {
                expect(Share.open).toHaveBeenCalledTimes(1);
            });
            const shareOptions = jest.mocked(Share.open).mock.calls[0][0] as {message?: string; url?: string};
            expect(shareOptions.url).toBe('https://chat.example.com/landing');
            expect(shareOptions.message).not.toContain('https://chat.example.com');
        } finally {
            Platform.select = originalSelect;
        }
    });

    it('uses canonical SiteURL from server config for caption, copy, and share while fetching QR from connection URL', async () => {
        const dbSpy = jest.spyOn(DatabaseManager, 'getServerDatabaseAndOperator').mockReturnValue({
            database: {},
            operator: {},
        } as unknown as ReturnType<typeof DatabaseManager.getServerDatabaseAndOperator>);
        jest.mocked(getConfigValue).mockResolvedValue('https://public.example.com/team/');

        const {getByTestId, getByText} = renderWithIntl(
            <ShareServerQr
                displayName='Acme Chat'
                serverUrl='https://internal-alias.corp.local'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByTestId('share_server_qr.server_url').props.children).toBe('public.example.com/team');
            expect(getByText('https://public.example.com/team/landing')).toBeTruthy();
        });
        expect(getByTestId('share_server_qr.image').props.source.uri).toBe('https://internal-alias.corp.local/api/v4/server_qr?mode=landing&format=png');

        fireEvent.press(getByTestId('share_server_qr.copy_url.button'));
        expect(Clipboard.setString).toHaveBeenCalledWith('https://public.example.com/team');

        fireEvent.press(getByTestId('share_server_qr.share_link.button'));
        await waitFor(() => {
            expect(Share.open).toHaveBeenCalledTimes(1);
        });
        expect(JSON.stringify(jest.mocked(Share.open).mock.calls[0][0])).toContain('https://public.example.com/team/landing');
        dbSpy.mockRestore();
    });

    it('forwards preauth secret header over HTTPS only and never attaches Authorization', () => {
        jest.mocked(NetworkManager.getClient).mockReturnValue({
            getRequestHeaders: () => ({
                Authorization: 'Bearer secret-session-token',
                [ClientConstants.HEADER_X_MATTERMOST_PREAUTH_SECRET]: 'waf-secret',
            }),
        } as unknown as ReturnType<typeof NetworkManager.getClient>);

        const {getByTestId} = renderWithIntl(
            <ShareServerQr
                displayName='Protected Server'
                serverUrl='https://protected.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(getByTestId('share_server_qr.image').props.source.headers).toEqual({
            [ClientConstants.HEADER_X_MATTERMOST_PREAUTH_SECRET]: 'waf-secret',
        });
    });
});
