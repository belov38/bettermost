// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import GenericClient, {type ClientResponse} from '@mattermost/react-native-network-client';
import React from 'react';
import {Alert} from 'react-native';

import {doPing} from '@actions/remote/general';
import {fetchConfigAndLicense} from '@actions/remote/systems';
import {DeepLink, Launch, Preferences, Screens, Sso} from '@constants';
import DatabaseManager from '@database/manager';
import {getServerCredentials} from '@init/credentials';
import SecurityManager from '@managers/security_manager';
import WebsocketManager from '@managers/websocket_manager';
import {getActiveServerUrl, getAllServers, getServerByDisplayName, getServerByIdentifier} from '@queries/app/servers';
import {navigateToRoot, navigateToScreen} from '@screens/navigation';
import {act, fireEvent, renderWithIntl, waitFor} from '@test/intl-test-helper';
import {parseDeepLink} from '@utils/deep_link';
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

jest.mock('@managers/websocket_manager', () => ({
    __esModule: true,
    default: {
        initializeClient: jest.fn(),
    },
}));

jest.mock('@queries/app/servers', () => ({
    getActiveServerUrl: jest.fn(),
    getAllServers: jest.fn(),
    getServerByDisplayName: jest.fn(),
    getServerByIdentifier: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
    navigateToRoot: jest.fn().mockResolvedValue(undefined),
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

jest.mock('@mattermost/react-native-network-client', () => ({
    head: jest.fn(),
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
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://other.example.com');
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

    it('clears previous preauthSecret and does not leak it to a new warm deep-link target', async () => {
        jest.mocked(doPing).
            mockResolvedValueOnce({error: {intl: {id: 'preauth', defaultMessage: 'preauth'}}, isPreauthError: true}).
            mockResolvedValueOnce({canReceiveNotifications: 'verified'});
        jest.mocked(getServerUrlAfterRedirect).
            mockResolvedValueOnce({url: 'https://server-a.example.com'}).
            mockResolvedValueOnce({url: 'https://server-b.example.com'});

        const {getByTestId, rerender} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://server-a.example.com/landing',
                    data: {serverUrl: 'server-a.example.com'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByTestId('server_form.preauth_secret.input')).toBeTruthy();
        });
        fireEvent.changeText(getByTestId('server_form.preauth_secret.input'), 'server-a-secret');
        expect(getByTestId('server_form.preauth_secret.input').props.value).toBe('server-a-secret');

        rerender(
            <Server
                coldStart={false}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://server-b.example.com/landing',
                    data: {serverUrl: 'server-b.example.com'},
                }}
                launchType={Launch.DeepLink}
                serverUrl='server-b.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://server-b.example.com',
            }));
        });
        expect(getServerUrlAfterRedirect).toHaveBeenLastCalledWith('https://server-b.example.com', false, undefined);
        expect(doPing).toHaveBeenLastCalledWith('https://server-b.example.com', true, undefined, undefined);
    });

    it('validates and auto-connects parsed host:port/subpath deep links without misreading host as scheme', async () => {
        const parsed = parseDeepLink('bettermost://chat.example.com:8443/sub/landing', true);
        expect(parsed).toEqual({
            type: DeepLink.Server,
            url: 'bettermost://chat.example.com:8443/sub/landing',
            data: {serverUrl: 'chat.example.com:8443/sub'},
        });
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'https://chat.example.com:8443/sub'});

        renderWithIntl(
            <Server
                coldStart={true}
                extra={parsed}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith('https://chat.example.com:8443/sub', false, undefined);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com:8443/sub',
                serverDisplayName: 'Acme Chat',
            }));
        });
    });

    it('prohibits HTTPS-to-HTTP fallback and rejects case-distinct tenant redirects for managed HTTPS servers', async () => {
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com/TenantA',
            serverName: 'Corp',
        });
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({error: new Error('TLS handshake failed')});

        const {getByText, unmount} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://allowed.example.com/TenantA/landing',
                    data: {serverUrl: 'allowed.example.com/TenantA'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByText('TLS handshake failed')).toBeTruthy();
        });

        // Must NOT retry over http:// when managed server explicitly requires https://
        expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        expect(doPing).not.toHaveBeenCalled();
        unmount();

        jest.clearAllMocks();
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com/TenantA',
            serverName: 'Corp',
        });
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'https://allowed.example.com/tenanta'});

        const second = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://allowed.example.com/TenantA/landing',
                    data: {serverUrl: 'allowed.example.com/TenantA'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(second.getByText('This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server')).toBeTruthy();
        });
        expect(doPing).not.toHaveBeenCalled();
    });

    it('switches to existing authenticated session BEFORE doPing when a redirect alias resolves to an already-loaded server', async () => {
        const setActiveSpy = jest.spyOn(DatabaseManager, 'setActiveServerDatabase').mockResolvedValue(undefined);
        searchUrlSpy.mockImplementation((target: string) => (target === 'https://chat.example.com' ? 'https://chat.example.com' : undefined));
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'https://chat.example.com'});

        renderWithIntl(
            <Server
                coldStart={false}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://alias.example.com/landing',
                    data: {serverUrl: 'alias.example.com'},
                }}
                isModal={true}
                launchType={Launch.AddServerFromDeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(setActiveSpy).toHaveBeenCalledWith('https://chat.example.com');
            expect(WebsocketManager.initializeClient).toHaveBeenCalledWith('https://chat.example.com', 'DeepLink');
            expect(navigateToRoot).toHaveBeenCalled();
        });
        expect(doPing).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
        setActiveSpy.mockRestore();
    });

    it('auto-connects other deep-link servers when managedConfig.serverUrl is a default and allowOtherServers is not false', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert');
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'true',
            serverUrl: 'https://default.example.com',
            serverName: 'Default Corp',
        });
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'https://other.example.com'});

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
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith('https://other.example.com', false, undefined);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://other.example.com',
                serverDisplayName: 'Acme Chat',
            }));
        });
        expect(alertSpy).not.toHaveBeenCalled();
    });

    it('cancels an in-flight displayName lookup when unmounted so stale lookups never ping or navigate', async () => {
        let resolveDisplayNameLookup!: (value: ServersModel | undefined) => void;
        jest.mocked(getServerByDisplayName).mockImplementationOnce(() => new Promise((resolve) => {
            resolveDisplayNameLookup = resolve;
        }));

        const {getByTestId, unmount} = renderWithIntl(
            <Server
                coldStart={true}
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://stale.example.com');
        fireEvent.changeText(getByTestId('server_form.server_display_name.input'), 'Stale Server');
        await waitFor(() => {
            expect(getByTestId('server_form.connect.button')).toBeTruthy();
        });

        fireEvent.press(getByTestId('server_form.connect.button'));
        unmount();

        await act(async () => {
            resolveDisplayNameLookup(undefined);
            await Promise.resolve();
        });

        expect(getServerUrlAfterRedirect).not.toHaveBeenCalled();
        expect(doPing).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('rejects an HTTPS-to-HTTP redirect downgrade to the same host/path using real getServerUrlAfterRedirect', async () => {
        const realUrlUtils = jest.requireActual('@utils/url');
        jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(realUrlUtils.getServerUrlAfterRedirect);
        jest.mocked(GenericClient.head).mockResolvedValueOnce({
            redirectUrls: ['http://allowed.example.com/sub'],
        } as ClientResponse);
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com/sub',
            serverName: 'Corp',
        });

        const {getByText} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://allowed.example.com/sub/landing',
                    data: {serverUrl: 'allowed.example.com/sub'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByText('This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server')).toBeTruthy();
        });
        expect(GenericClient.head).toHaveBeenCalledWith('https://allowed.example.com/sub', {headers: {}});
        expect(doPing).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('treats case-distinct tenants (/Tenant vs /tenant) as distinct attempts and cancels the in-flight first tenant', async () => {
        let resolveFirstHead!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).
            mockImplementationOnce(() => new Promise((resolve) => {
                resolveFirstHead = resolve;
            })).
            mockResolvedValueOnce({url: 'https://chat.example.com/tenant'});

        const {rerender} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/Tenant/landing',
                    data: {serverUrl: 'chat.example.com/Tenant'},
                }}
                launchType={Launch.DeepLink}
                serverUrl='chat.example.com/Tenant'
                theme={Preferences.THEMES.denim}
            />,
        );

        rerender(
            <Server
                coldStart={false}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/tenant/landing',
                    data: {serverUrl: 'chat.example.com/tenant'},
                }}
                launchType={Launch.DeepLink}
                serverUrl='chat.example.com/tenant'
                theme={Preferences.THEMES.denim}
            />,
        );

        await act(async () => {
            resolveFirstHead({url: 'https://chat.example.com/Tenant'});
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com/tenant',
            }));
        });
        expect(navigateToScreen).toHaveBeenCalledTimes(1);
    });

    it('does not strip tenant subpath to parent deployment when DeepLink.Server config fetch fails or lacks DiagnosticId', async () => {
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({url: 'https://chat.example.com/tenant'});
        jest.mocked(fetchConfigAndLicense).mockResolvedValueOnce({error: new Error('Tenant config failed')});

        const {getByTestId, getByText} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://chat.example.com/tenant/landing',
                    data: {serverUrl: 'chat.example.com/tenant'},
                }}
                launchType={Launch.DeepLink}
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(getByText('Tenant config failed')).toBeTruthy();
        });
        expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        expect(getByTestId('server_form.server_url.input').props.value).toBe('chat.example.com/tenant');
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('does not clear a newer attempt loading state when a stale security check resolves', async () => {
        let resolveStaleJailbreak!: (value: boolean) => void;
        let resolveSecondHead!: (value: {url: string}) => void;

        jest.mocked(getServerUrlAfterRedirect).
            mockResolvedValueOnce({url: 'https://first.example.com'}).
            mockImplementationOnce(() => new Promise((resolve) => {
                resolveSecondHead = resolve;
            }));
        jest.mocked(fetchConfigAndLicense).mockResolvedValueOnce({
            config: {...baseConfig, MobileJailbreakProtection: 'true'},
            license: baseLicense,
        });
        jest.mocked(SecurityManager.isDeviceJailbroken).mockImplementationOnce(() => new Promise((resolve) => {
            resolveStaleJailbreak = resolve;
        }));

        const {getByText, rerender} = renderWithIntl(
            <Server
                coldStart={true}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://first.example.com/landing',
                    data: {serverUrl: 'first.example.com'},
                }}
                launchType={Launch.DeepLink}
                serverUrl='first.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await waitFor(() => {
            expect(SecurityManager.isDeviceJailbroken).toHaveBeenCalledTimes(1);
        });

        rerender(
            <Server
                coldStart={false}
                extra={{
                    type: DeepLink.Server,
                    url: 'bettermost://second.example.com/landing',
                    data: {serverUrl: 'second.example.com'},
                }}
                launchType={Launch.DeepLink}
                serverUrl='second.example.com'
                theme={Preferences.THEMES.denim}
            />,
        );

        await act(async () => {
            resolveStaleJailbreak(true);
            await Promise.resolve();
        });

        // Second attempt must still show Connecting (not cleared by stale attempt's security check).
        expect(getByText('Connecting')).toBeTruthy();

        await act(async () => {
            resolveSecondHead({url: 'https://second.example.com'});
            await Promise.resolve();
        });
    });

    it('cancels a pending HTTP attempt and restarts over HTTPS when EMM updates managed server scheme from http to https', async () => {
        let resolveHttpHead!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).
            mockImplementationOnce(() => new Promise((resolve) => {
                resolveHttpHead = resolve;
            })).
            mockResolvedValueOnce({url: 'https://chat.example.com'});

        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'http://chat.example.com',
            serverName: 'Corp',
        });

        const {rerender} = renderWithIntl(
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
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith('http://chat.example.com', false, undefined);
        });

        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://chat.example.com',
            serverName: 'Corp',
        });

        rerender(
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

        await act(async () => {
            resolveHttpHead({url: 'http://chat.example.com'});
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
            }));
        });
        expect(navigateToScreen).toHaveBeenCalledTimes(1);
    });

    it('cancels an in-flight permissive attempt and restarts under strict EMM when allowOtherServers tightens true -> false', async () => {
        let resolvePermissiveHead!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).
            mockImplementationOnce(() => new Promise((resolve) => {
                resolvePermissiveHead = resolve;
            })).
            mockResolvedValueOnce({url: 'https://chat.example.com'});

        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'true',
            serverUrl: 'https://chat.example.com',
            serverName: 'Corp',
        });

        const {rerender} = renderWithIntl(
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
            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        });

        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://chat.example.com',
            serverName: 'Corp',
        });

        rerender(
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

        await act(async () => {
            // Even if the stale permissive attempt redirected to another host, it must be ignored.
            resolvePermissiveHead({url: 'https://redirected-other.example.com'});
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
            }));
        });
        expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(2);
        expect(navigateToScreen).toHaveBeenCalledTimes(1);
    });
});
