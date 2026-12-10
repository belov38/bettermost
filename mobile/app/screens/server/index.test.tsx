// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import React from 'react';
import {Alert} from 'react-native';

import {doPing} from '@actions/remote/general';
import {fetchConfigAndLicense} from '@actions/remote/systems';
import {DeepLink, Launch, Preferences, Screens, Sso} from '@constants';
import DatabaseManager from '@database/manager';
import {getServerCredentials} from '@init/credentials';
import {getAllServers, getServerByDisplayName, getServerByIdentifier} from '@queries/app/servers';
import {navigateToScreen} from '@screens/navigation';
import {fireEvent, renderWithIntl, waitFor} from '@test/intl-test-helper';
import {getServerUrlAfterRedirect} from '@utils/url';

import Server, {resolveAutoDisplayName} from './index';

import type ServersModel from '@typings/database/models/app/servers';

jest.mock('@actions/remote/general', () => ({
    doPing: jest.fn(),
}));

jest.mock('@actions/remote/systems', () => ({
    fetchConfigAndLicense: jest.fn(),
}));

jest.mock('@init/credentials', () => ({
    getServerCredentials: jest.fn(),
}));

jest.mock('@init/push_notifications', () => ({
    __esModule: true,
    default: {
        registerIfNeeded: jest.fn(),
    },
}));

jest.mock('@managers/network_manager', () => ({
    __esModule: true,
    default: {
        invalidateClient: jest.fn(),
    },
}));

jest.mock('@managers/security_manager', () => ({
    __esModule: true,
    default: {
        isDeviceJailbroken: jest.fn().mockResolvedValue(false),
        authenticateWithBiometrics: jest.fn().mockResolvedValue(true),
    },
}));

jest.mock('@queries/app/servers', () => ({
    getAllServers: jest.fn(),
    getServerByDisplayName: jest.fn(),
    getServerByIdentifier: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
    navigateToScreen: jest.fn(),
}));

jest.mock('@utils/push_proxy', () => ({
    canReceiveNotifications: jest.fn(),
}));

jest.mock('@utils/url', () => ({
    ...jest.requireActual('@utils/url'),
    getServerUrlAfterRedirect: jest.fn(),
}));

jest.mock('@mattermost/react-native-emm', () => ({
    useManagedConfig: jest.fn(),
}));

jest.mock('expo-router', () => ({
    useFocusEffect: jest.fn(),
    useNavigation: () => ({
        addListener: jest.fn(() => jest.fn()),
    }),
}));

const baseConfig: ClientConfig = {
    DiagnosticId: 'diag-123',
    EnableSignInWithEmail: 'true',
    EnableSignInWithUsername: 'true',
    SiteName: '  Acme Chat  ',
    Version: '10.0.0',
} as ClientConfig;

const baseLicense: ClientLicense = {
    IsLicensed: 'false',
} as ClientLicense;

describe('resolveAutoDisplayName', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(getAllServers).mockResolvedValue([]);
    });

    it('uses trimmed SiteName when available and unused', async () => {
        await expect(resolveAutoDisplayName('https://chat.example.com', '  Acme Chat  ')).resolves.toBe('Acme Chat');
    });

    it('falls back to cleaned hostname when SiteName is empty or whitespace', async () => {
        await expect(resolveAutoDisplayName('https://chat.example.com/subpath', '   ')).resolves.toBe('chat.example.com');
        await expect(resolveAutoDisplayName('https://chat.example.com', undefined)).resolves.toBe('chat.example.com');
    });

    it('disambiguates colliding display name using hostname first, then numeric suffix', async () => {
        jest.mocked(getAllServers).mockResolvedValueOnce([
            {url: 'https://first.example.com', displayName: 'Bettermost', lastActiveAt: 100} as ServersModel,
        ]);

        await expect(resolveAutoDisplayName('https://second.example.com', 'Bettermost')).resolves.toBe('Bettermost (second.example.com)');

        jest.mocked(getAllServers).mockResolvedValueOnce([
            {url: 'https://first.example.com', displayName: 'Bettermost', lastActiveAt: 100} as ServersModel,
            {url: 'https://other.example.com', displayName: 'Bettermost (second.example.com)', lastActiveAt: 100} as ServersModel,
        ]);

        await expect(resolveAutoDisplayName('https://second.example.com', 'Bettermost')).resolves.toBe('Bettermost (2)');
    });

    it('allows reusing display name belonging to a logged-out server or the same server URL', async () => {
        jest.mocked(getAllServers).mockResolvedValueOnce([
            {url: 'https://other.example.com', displayName: 'Acme', lastActiveAt: 0} as ServersModel,
        ]);
        await expect(resolveAutoDisplayName('https://chat.example.com', 'Acme')).resolves.toBe('Acme');

        jest.mocked(getAllServers).mockResolvedValueOnce([
            {url: 'https://chat.example.com/', displayName: 'Acme', lastActiveAt: 100} as ServersModel,
        ]);
        await expect(resolveAutoDisplayName('https://chat.example.com', 'Acme')).resolves.toBe('Acme');
    });
});

describe('Server screen DeepLink.Server auto-connect', () => {
    let searchUrlSpy: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(useManagedConfig).mockReturnValue({});
        searchUrlSpy = jest.spyOn(DatabaseManager, 'searchUrl').mockReturnValue(undefined);
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({url: 'https://chat.example.com'});
        jest.mocked(doPing).mockResolvedValue({canReceiveNotifications: 'verified'});
        jest.mocked(fetchConfigAndLicense).mockResolvedValue({config: baseConfig, license: baseLicense});
        jest.mocked(getAllServers).mockResolvedValue([]);
        jest.mocked(getServerByDisplayName).mockResolvedValue(undefined);
        jest.mocked(getServerByIdentifier).mockResolvedValue(undefined);
        jest.mocked(getServerCredentials).mockResolvedValue(null);
    });

    afterEach(() => {
        searchUrlSpy.mockRestore();
    });

    it('auto-connects on cold-start DeepLink.Server with zero typing and derives displayName from SiteName', async () => {
        renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/landing',
                    data: {serverUrl: 'chat.example.com'},
                }}
                launchType={Launch.DeepLink}
                serverUrl=''
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
                launchType: Launch.Normal,
                extra: undefined,
            }));
        });
    });

    it('auto-connects on warm-start Launch.AddServerFromDeepLink and navigates straight to SSO when single SSO is enabled', async () => {
        jest.mocked(fetchConfigAndLicense).mockResolvedValue({
            config: {
                DiagnosticId: 'diag-sso',
                EnableSignInWithEmail: 'false',
                EnableSignInWithUsername: 'false',
                EnableSignUpWithOpenId: 'true',
                SiteName: '',
                Version: '10.0.0',
            } as ClientConfig,
            license: {IsLicensed: 'true'} as ClientLicense,
        });

        renderWithIntl(
            <Server
                coldStart={false}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://sso.example.com/landing',
                    data: {serverUrl: 'sso.example.com'},
                }}
                isModal={true}
                launchType={Launch.AddServerFromDeepLink}
                serverUrl='sso.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.SSO, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'chat.example.com',
                ssoType: Sso.OPENID,
                launchType: Launch.Normal,
                extra: undefined,
            }));
        });
    });

    it('auto-connects when already on Server screen and params update with a DeepLink.Server', async () => {
        const {rerender} = renderWithIntl(
            <Server
                coldStart={true}
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(getServerUrlAfterRedirect).not.toHaveBeenCalled();

        rerender(
            <Server
                coldStart={false}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/landing',
                    data: {serverUrl: 'chat.example.com'},
                }}
                launchType={Launch.DeepLink}
                serverUrl='chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
            }));
        });
    });

    it('does not double-connect on re-render with the same deep link URL', async () => {
        const extra = {
            type: DeepLink.Server,
            url: 'bettermost://chat.example.com/landing',
            data: {serverUrl: 'chat.example.com'},
        } as const;

        const {rerender} = renderWithIntl(
            <Server
                coldStart={true}
                extra={extra}
                launchType={Launch.DeepLink}
                serverUrl='chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledTimes(1);
        });

        rerender(
            <Server
                coldStart={true}
                extra={{...extra}}
                launchType={Launch.DeepLink}
                serverUrl='chat.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
            expect(navigateToScreen).toHaveBeenCalledTimes(1);
        });
    });

    it('stays on Server screen with url pre-filled and error shown when ping fails with preauth error, and allows manual retry', async () => {
        jest.mocked(doPing).
            mockResolvedValueOnce({error: {intl: {id: 'preauth', defaultMessage: 'preauth'}}, isPreauthError: true}).
            mockResolvedValueOnce({canReceiveNotifications: 'verified'});

        const {getByTestId} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/landing',
                    data: {serverUrl: 'chat.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByTestId('server_form.preauth_secret.input')).toBeTruthy();
        });
        expect(navigateToScreen).not.toHaveBeenCalled();
        expect(getByTestId('server_form.server_url.input').props.value).toBe('chat.example.com');

        fireEvent.changeText(getByTestId('server_form.preauth_secret.input'), 'top-secret');
        await waitFor(() => {
            expect(getByTestId('server_form.connect.button')).toBeTruthy();
        });

        fireEvent.press(getByTestId('server_form.connect.button'));

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
            }));
        });
    });

    it('blocks DeepLink.Server and alerts when EMM restricts to another server', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert');
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
            serverName: 'Corp',
        });

        renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://other.example.com/landing',
                    data: {serverUrl: 'other.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(getServerUrlAfterRedirect).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('allows and auto-connects when DeepLink.Server matches EMM allowed server (ignoring protocol difference)', async () => {
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://chat.example.com',
            serverName: 'Corp',
        });

        renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/landing',
                    data: {serverUrl: 'chat.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith('https://chat.example.com', false, undefined);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Corp',
            }));
        });
    });

    it('does not auto-connect if the server is already loaded in DatabaseManager', async () => {
        searchUrlSpy.mockReturnValue('https://chat.example.com');

        renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/landing',
                    data: {serverUrl: 'chat.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).not.toHaveBeenCalled();
        });
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('stays on Server screen with url pre-filled and error shown when network ping fails', async () => {
        jest.mocked(doPing).mockResolvedValueOnce({error: new Error('Network unreachable')});

        const {getByTestId, getByText} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://offline.example.com/landing',
                    data: {serverUrl: 'offline.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByText('Network unreachable')).toBeTruthy();
        });
        expect(getByTestId('server_form.server_url.input').props.value).toBe('offline.example.com');
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('blocks connection when EMM-allowed URL redirects to a different server', async () => {
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
            serverName: 'Corp',
        });
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'https://evil.example.com'});

        const {getByText} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://allowed.example.com/landing',
                    data: {serverUrl: 'allowed.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByText('This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server')).toBeTruthy();
        });
        expect(doPing).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
    });
});
