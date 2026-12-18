// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm, {useManagedConfig} from '@mattermost/react-native-emm';
import GenericClient, {type ClientResponse} from '@mattermost/react-native-network-client';
import React from 'react';
import {Alert, DeviceEventEmitter, Platform} from 'react-native';

import {doPing} from '@actions/remote/general';
import {fetchConfigAndLicense} from '@actions/remote/systems';
import {DeepLink, Events, Launch, Preferences, Screens, Sso} from '@constants';
import DatabaseManager from '@database/manager';
import {getServerCredentials} from '@init/credentials';
import SecurityManager from '@managers/security_manager';
import WebsocketManager from '@managers/websocket_manager';
import {getActiveServerUrl, getAllServers, getServerByIdentifier} from '@queries/app/servers';
import {navigateToRoot, navigateToScreen} from '@screens/navigation';
import {completeMobileQrSignInNavigation} from '@screens/scan_server_qr/helpers';
import {act, fireEvent, renderWithIntl, waitFor} from '@test/intl-test-helper';
import {handleDeepLink, parseDeepLink} from '@utils/deep_link';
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
    getServerByIdentifier: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
    navigateToRoot: jest.fn().mockResolvedValue(undefined),
    navigateToScreen: jest.fn(),
}));

jest.mock('@screens/scan_server_qr/helpers', () => ({
    completeMobileQrSignInNavigation: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@utils/deep_link', () => ({
    ...jest.requireActual('@utils/deep_link'),
    handleDeepLink: jest.fn(),
    alertInvalidDeepLink: jest.fn(),
}));

jest.mock('@utils/push_proxy', () => ({
    canReceiveNotifications: jest.fn(),
}));

jest.mock('@utils/url', () => ({
    ...jest.requireActual('@utils/url'),
    getServerUrlAfterRedirect: jest.fn(),
}));

jest.mock('@mattermost/react-native-emm', () => ({
    __esModule: true,
    default: {
        getManagedConfig: jest.fn(),
    },
    useManagedConfig: jest.fn(),
}));

jest.mock('@mattermost/react-native-network-client', () => ({
    head: jest.fn(),
}));

const mockNavigationListeners: Record<string, Array<(e?: unknown) => void>> = {};
const mockAddListener = jest.fn((event: string, listener: (e?: unknown) => void) => {
    if (!mockNavigationListeners[event]) {
        mockNavigationListeners[event] = [];
    }
    mockNavigationListeners[event].push(listener);
    return () => {
        mockNavigationListeners[event] = (mockNavigationListeners[event] || []).filter((fn) => fn !== listener);
    };
});

jest.mock('expo-router', () => ({
    useFocusEffect: jest.fn(),
    useNavigation: () => ({
        addListener: mockAddListener,
        isFocused: jest.fn(() => true),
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
            expect(setActiveSpy).toHaveBeenCalledWith('https://chat.example.com', {shouldActivate: expect.any(Function)});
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

    it('asks for the secret on a pre-auth challenge before ping without retrying over HTTP', async () => {
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({error: {status_code: 403, headers: {'X-Reject-Reason': 'pre-auth'}}});
        const {getByTestId, findByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://first.example.com');
        fireEvent.press(getByTestId('server_form.connect.button'));
        expect(await findByTestId('server_form.preauth_secret.input')).toBeTruthy();
        expect(getByTestId('server_form.connect.button.disabled')).toBeDisabled();
        expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        expect(doPing).not.toHaveBeenCalled();
    });

    it('clears the server secret when the address changes', async () => {
        jest.mocked(getServerUrlAfterRedirect).mockImplementation(async (url) => ({url}));
        jest.mocked(doPing).mockResolvedValueOnce({error: {intl: {id: 'preauth', defaultMessage: 'preauth'}}, isPreauthError: true});
        const {getByTestId, findByTestId, queryByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://first.example.com');
        fireEvent.press(getByTestId('server_form.connect.button'));
        fireEvent.changeText(await findByTestId('server_form.preauth_secret.input'), 'first-secret');
        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://second.example.com');
        expect(queryByTestId('server_form.preauth_secret.input')).toBeNull();
        fireEvent.press(getByTestId('server_form.connect.button'));
        await waitFor(() => {
            expect(doPing).toHaveBeenLastCalledWith('https://second.example.com', true, undefined, undefined);
        });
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

describe('Server screen in-app QR scanner', () => {
    const validQrToken = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
    let searchUrlSpy: jest.SpyInstance;
    let setActiveDbSpy: jest.SpyInstance;

    const scanAndDismissOnIos = async (
        getByTestId: (id: string) => any,
        data: string,
    ) => {
        const onDismiss = getByTestId('server.scan_qr.modal').props.onDismiss;
        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({
                type: 'qr',
                data,
            });
        });
        await act(async () => {
            onDismiss();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        jest.clearAllMocks();
        Object.keys(mockNavigationListeners).forEach((key) => {
            delete mockNavigationListeners[key];
        });
        jest.mocked(useManagedConfig).mockReturnValue({});
        jest.mocked(Emm.getManagedConfig).mockReturnValue(undefined as unknown as ManagedConfig);
        searchUrlSpy = jest.spyOn(DatabaseManager, 'searchUrl').mockReturnValue(undefined);
        setActiveDbSpy = jest.spyOn(DatabaseManager, 'setActiveServerDatabase').mockResolvedValue(undefined);
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({url: 'https://chat.example.com'});
        jest.mocked(doPing).mockResolvedValue({canReceiveNotifications: 'verified'});
        jest.mocked(fetchConfigAndLicense).mockResolvedValue({config: baseConfig, license: baseLicense});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://other.example.com');
        jest.mocked(getAllServers).mockResolvedValue([]);
        jest.mocked(getServerByIdentifier).mockResolvedValue(undefined);
        jest.mocked(getServerCredentials).mockResolvedValue(null);
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: false});
    });

    afterEach(() => {
        jest.useRealTimers();
        searchUrlSpy.mockRestore();
        setActiveDbSpy.mockRestore();
    });

    it('distinguishes a private sign-in code from an address before opening the camera', () => {
        const {getByTestId, getByText} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );
        expect(getByText('Sign in with a QR code')).toBeOnTheScreen();
        expect(getByTestId('server_form.scan_qr.button')).toHaveProp('accessibilityLabel', 'Sign in with a QR code');
        expect(getByTestId('server_form.server_url.input')).toHaveProp('accessibilityLabel', 'Enter Server URL');
        expect(getByTestId('server_form.private_code_hint')).toHaveTextContent(/Never share it/);
        expect(getByTestId('server_form.address_hint')).toHaveTextContent(/You’ll still need to sign in/);
        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        expect(getByTestId('scan_server_qr.instruction')).toHaveTextContent(/on your own computer/);
        expect(getByTestId('scan_server_qr.address_hint')).toHaveTextContent(/only fills in the address/);
        expect(handleDeepLink).not.toHaveBeenCalled();
    });

    it('hides the Scan QR code button when EMM locks servers', () => {
        searchUrlSpy.mockReturnValue('https://corp.example.com');
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://corp.example.com',
            serverName: 'Corp',
        });

        const {queryByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(queryByTestId('server_form.scan_qr.button')).toBeNull();
        expect(queryByTestId('server_form.private_code_hint')).toBeNull();
        expect(queryByTestId('server_form.address_hint')).toBeNull();
    });

    it('asks only for the address and uses the server name for manual connections', async () => {
        const {getByTestId, queryByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(queryByTestId('server_form.advanced_options.toggle')).toBeNull();
        expect(queryByTestId('server_form.server_display_name.input')).toBeNull();
        expect(queryByTestId('server_form.preauth_secret.input')).toBeNull();
        expect(getByTestId('server_form.connect.button.disabled')).toBeDisabled();
        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://chat.example.com');
        fireEvent.press(getByTestId('server_form.connect.button'));
        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
            }));
        });
        expect(handleDeepLink).not.toHaveBeenCalled();
    });

    it('disables the Scan QR code button while connecting', async () => {
        jest.mocked(getServerUrlAfterRedirect).mockImplementation(() => new Promise(() => undefined));

        const {getByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://chat.example.com');
        await act(async () => {
            fireEvent.press(getByTestId('server_form.connect.button'));
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(getByTestId('server_form.scan_qr.button').props.accessibilityState?.disabled).toBe(true);
        });
    });

    it('opens the scanner on cold-start unauthenticated Server, clears stale preauth secret, and auto-connects a scanned server QR', async () => {
        const {getByTestId, queryByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        jest.mocked(doPing).mockResolvedValueOnce({error: {intl: {id: 'preauth', defaultMessage: 'preauth'}}, isPreauthError: true});
        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://first.example.com');
        fireEvent.press(getByTestId('server_form.connect.button'));
        await waitFor(() => {
            expect(getByTestId('server_form.preauth_secret.input')).toBeTruthy();
        });
        fireEvent.changeText(getByTestId('server_form.preauth_secret.input'), 'stale-secret');

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        expect(getByTestId('scan_server_qr.camera')).toBeTruthy();

        await scanAndDismissOnIos(getByTestId, 'bettermost://chat.example.com/landing');

        expect(queryByTestId('scan_server_qr.camera')).toBeNull();

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
                isModal: undefined,
            }));
        });
        expect(doPing).toHaveBeenCalledWith('https://chat.example.com', true, undefined, undefined);
    });

    it('works in authenticated Add Server modal context (isModal=true) and navigates to modal Login', async () => {
        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://chat.example.com/landing');

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
                isModal: true,
                launchType: Launch.AddServer,
            }));
        });
    });

    it('switches to an already-signed-in server and dismisses modal when scanned from authenticated Add Server', async () => {
        searchUrlSpy.mockReturnValue('https://chat.example.com');

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://chat.example.com/landing');

        await waitFor(() => {
            expect(setActiveDbSpy).toHaveBeenCalledWith('https://chat.example.com', {shouldActivate: expect.any(Function)});
            expect(WebsocketManager.initializeClient).toHaveBeenCalledWith('https://chat.example.com', 'DeepLink');
            expect(navigateToRoot).toHaveBeenCalledTimes(1);
        });
        expect(doPing).not.toHaveBeenCalled();
    });

    it('switches to an already-signed-in server and navigates to HOME when scanned from unauthenticated Server', async () => {
        searchUrlSpy.mockReturnValue('https://chat.example.com');

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={false}
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://chat.example.com');

        await waitFor(() => {
            expect(setActiveDbSpy).toHaveBeenCalledWith('https://chat.example.com', {shouldActivate: expect.any(Function)});
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.HOME, {
                launchType: Launch.Normal,
                serverUrl: 'https://chat.example.com',
            }, true);
        });
    });

    it('switches cleanly when a scanned server QR redirects to an already-signed-in server', async () => {
        searchUrlSpy.mockImplementation((url: string) => (url === 'https://chat.example.com' ? 'https://chat.example.com' : undefined));
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({url: 'https://chat.example.com'});

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://short.example.com');

        await waitFor(() => {
            expect(setActiveDbSpy).toHaveBeenCalledWith('https://chat.example.com', {shouldActivate: expect.any(Function)});
            expect(navigateToRoot).toHaveBeenCalledTimes(1);
        });
    });

    it('delegates Mobile QR Login scans to handleDeepLink and completes post-login navigation when signedIn is true', async () => {
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: true, needsEntry: true});

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, `bettermost://chat.example.com/login/mobile_qr?t=${validQrToken}`);

        await waitFor(() => {
            expect(handleDeepLink).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: DeepLink.MobileQrLogin,
                    data: {
                        serverUrl: 'chat.example.com',
                        token: validQrToken,
                    },
                }),
                expect.any(Object),
            );
            expect(completeMobileQrSignInNavigation).toHaveBeenCalledWith(true);
        });
        expect(doPing).not.toHaveBeenCalled();
    });

    it('does not navigate when Mobile QR Login is cancelled or fails', async () => {
        jest.mocked(handleDeepLink).mockResolvedValue({error: true, alertShown: true, signedIn: false});

        const {getByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, `https://chat.example.com/login/mobile_qr?t=${validQrToken}`);

        await waitFor(() => {
            expect(handleDeepLink).toHaveBeenCalledTimes(1);
        });
        expect(completeMobileQrSignInNavigation).not.toHaveBeenCalled();
    });

    it('waits strictly for Modal onDismiss on iOS without firing via timers and runs the pending action exactly once', async () => {
        jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate']});
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: false});

        const {getByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        const onDismiss = getByTestId('server.scan_qr.modal').props.onDismiss;
        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({
                type: 'qr',
                data: `https://chat.example.com/login/mobile_qr?t=${validQrToken}`,
            });
        });

        // Advancing timers alone must NOT invoke the pending action before iOS Modal onDismiss fires.
        act(() => {
            jest.advanceTimersByTime(1000);
        });
        expect(handleDeepLink).not.toHaveBeenCalled();

        // Invoking onDismiss (even twice) triggers the pending action exactly once.
        await act(async () => {
            onDismiss();
            onDismiss();
            await Promise.resolve();
        });
        expect(handleDeepLink).toHaveBeenCalledTimes(1);
    });

    it('runs the scanned action immediately on Android without waiting for onDismiss', async () => {
        const originalOS = Platform.OS;
        Object.defineProperty(Platform, 'OS', {configurable: true, value: 'android'});

        try {
            jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: false});

            const {getByTestId} = renderWithIntl(
                <Server
                    launchType={Launch.Normal}
                    theme={Preferences.THEMES.denim}
                />,
            );

            fireEvent.press(getByTestId('server_form.scan_qr.button'));
            act(() => {
                getByTestId('scan_server_qr.camera').props.onBarcodeScanned({
                    type: 'qr',
                    data: `https://chat.example.com/login/mobile_qr?t=${validQrToken}`,
                });
            });

            await waitFor(() => {
                expect(handleDeepLink).toHaveBeenCalledTimes(1);
            });
        } finally {
            Object.defineProperty(Platform, 'OS', {configurable: true, value: originalOS});
        }
    });

    it('closes the embedded scanner modal when the parent Server screen blurs', () => {
        const {getByTestId, queryByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        expect(getByTestId('scan_server_qr.camera')).toBeTruthy();

        act(() => {
            (mockNavigationListeners.blur || []).forEach((listener) => listener());
        });

        expect(queryByTestId('scan_server_qr.camera')).toBeNull();
    });

    it('blocks a scanned server QR with EMM denied alert if EMM policy tightens before Modal dismisses', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());

        const {getByTestId, rerender} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        expect(getByTestId('scan_server_qr.camera')).toBeTruthy();
        const onDismiss = getByTestId('server.scan_qr.modal').props.onDismiss;

        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({
                type: 'qr',
                data: 'https://unauthorized.example.com/landing',
            });
        });

        // Simulate MDM tightening EMM before the iOS modal finishes dismissing.
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://corp.example.com',
        });
        rerender(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        await act(async () => {
            onDismiss();
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(doPing).not.toHaveBeenCalled();
        alertSpy.mockRestore();
    });

    it('invalidates an in-flight scanned redirect in Launch.AddServer and alerts when EMM tightens while redirect is pending', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        let resolveRedirect!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(() => new Promise((resolve) => {
            resolveRedirect = resolve;
        }));

        const {getByTestId, rerender} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://unauthorized.example.com/landing');

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        });

        // Tighten EMM policy while the scanned redirect request is still pending.
        const restrictedConfig: ManagedConfig = {
            allowOtherServers: 'false',
            serverUrl: 'https://corp.example.com',
        };
        jest.mocked(Emm.getManagedConfig).mockReturnValue(restrictedConfig);
        jest.mocked(useManagedConfig).mockReturnValue(restrictedConfig);
        rerender(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        await act(async () => {
            resolveRedirect({url: 'https://unauthorized.example.com'});
            await Promise.resolve();
        });

        expect(alertSpy).toHaveBeenCalledWith(
            '',
            'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
        );
        expect(doPing).not.toHaveBeenCalled();
        expect(setActiveDbSpy).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
        expect(navigateToRoot).not.toHaveBeenCalled();
        alertSpy.mockRestore();
    });

    it('re-reads live Emm.getManagedConfig() after a pending redirect in Launch.AddServer even before React re-renders', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        let resolveRedirect!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(() => new Promise((resolve) => {
            resolveRedirect = resolve;
        }));

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://unauthorized.example.com/landing');

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        });

        // Live native EMM config updates mid-redirect without a React hook re-render yet.
        jest.mocked(Emm.getManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://corp.example.com',
        });

        await act(async () => {
            resolveRedirect({url: 'https://unauthorized.example.com'});
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(doPing).not.toHaveBeenCalled();
        expect(setActiveDbSpy).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
        expect(navigateToRoot).not.toHaveBeenCalled();
        alertSpy.mockRestore();
    });

    it('rejects a scanned alias URL that redirects to an EMM-allowed destination when EMM tightens mid-redirect to disallow the scanned alias', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        let resolveRedirect!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(() => new Promise((resolve) => {
            resolveRedirect = resolve;
        }));

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://alias.example.com');

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
        });

        // Policy tightens mid-redirect to allow only https://allowed.example.com (disallowing https://alias.example.com).
        jest.mocked(Emm.getManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });

        await act(async () => {
            resolveRedirect({url: 'https://allowed.example.com'});
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(doPing).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
        expect(navigateToRoot).not.toHaveBeenCalled();
        alertSpy.mockRestore();
    });

    it('blocks queued setActiveServerDatabase write and skips ACTIVE_SERVER_CHANGED and websocket init when EMM tightens while DB write is queued', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        const emitSpy = jest.spyOn(DeviceEventEmitter, 'emit');

        // Use real mock DatabaseManager.setActiveServerDatabase backed by WatermelonDB.
        setActiveDbSpy.mockRestore();
        await DatabaseManager.init(['https://chat.example.com', 'https://other.example.com']);
        searchUrlSpy.mockReturnValue('https://chat.example.com');

        let releaseQueuedWrite!: () => void;
        const writeGate = new Promise<void>((resolve) => {
            releaseQueuedWrite = resolve;
        });

        // Hold the app database write queue so setActiveServerDatabase waits behind it.
        const holdingWrite = DatabaseManager.appDatabase!.database.write(async () => {
            await writeGate;
        });

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://chat.example.com/landing');

        // Tighten live EMM policy while setActiveServerDatabase is queued in database.write.
        jest.mocked(Emm.getManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://corp.example.com',
        });

        await act(async () => {
            releaseQueuedWrite();
            await holdingWrite;
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(emitSpy).not.toHaveBeenCalledWith(Events.ACTIVE_SERVER_CHANGED, expect.anything());
        expect(WebsocketManager.initializeClient).not.toHaveBeenCalled();
        expect(navigateToRoot).not.toHaveBeenCalled();

        emitSpy.mockRestore();
        alertSpy.mockRestore();
        await DatabaseManager.destroyServerDatabase('https://chat.example.com');
        await DatabaseManager.destroyServerDatabase('https://other.example.com');
    });

    it('cancels an in-flight scanned connection attempt when the user manually edits the URL field', async () => {
        let resolveRedirect!: (value: {url: string}) => void;
        jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(() => new Promise((resolve) => {
            resolveRedirect = resolve;
        }));

        const {getByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://scanned.example.com/landing');

        await waitFor(() => {
            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
            expect(getByTestId('server_form.scan_qr.button').props.accessibilityState?.disabled).toBe(true);
        });

        // User manually edits the URL while the scanned redirect is still in flight.
        fireEvent.changeText(getByTestId('server_form.server_url.input'), 'https://manual.example.com');

        await waitFor(() => {
            expect(getByTestId('server_form.scan_qr.button').props.accessibilityState?.disabled).toBe(false);
        });

        // Resolving the stale scanned redirect must not ping or navigate to Login.
        await act(async () => {
            resolveRedirect({url: 'https://scanned.example.com'});
            await Promise.resolve();
        });

        expect(doPing).not.toHaveBeenCalled();
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('blocks a Mobile QR Login scan for an already-signed-in server disallowed by live EMM policy before delegating', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        searchUrlSpy.mockReturnValue('https://disallowed.example.com');

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        const onDismiss = getByTestId('server.scan_qr.modal').props.onDismiss;
        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({
                type: 'qr',
                data: `bettermost://disallowed.example.com/login/mobile_qr?t=${validQrToken}`,
            });
        });

        jest.mocked(Emm.getManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://corp.example.com',
        });

        await act(async () => {
            onDismiss();
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(handleDeepLink).not.toHaveBeenCalled();
        alertSpy.mockRestore();
    });

    it('falls back to pre-filled Server screen on pre-auth secret error and lets user connect without typing displayName', async () => {
        jest.mocked(doPing).
            mockResolvedValueOnce({error: {intl: {id: 'preauth.err', defaultMessage: 'Preauth required'}}, isPreauthError: true}).
            mockResolvedValueOnce({canReceiveNotifications: 'verified'});

        const {getByTestId} = renderWithIntl(
            <Server
                launchType={Launch.Normal}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://chat.example.com/landing');

        await waitFor(() => {
            expect(getByTestId('server_form.preauth_secret.input')).toBeTruthy();
            expect(getByTestId('server_form.server_url.input').props.value).toBe('https://chat.example.com');
        });

        fireEvent.changeText(getByTestId('server_form.preauth_secret.input'), 'my-secret');
        fireEvent.press(getByTestId('server_form.connect.button'));

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.LOGIN, expect.objectContaining({
                serverUrl: 'https://chat.example.com',
                serverDisplayName: 'Acme Chat',
            }));
        });
        expect(doPing).toHaveBeenLastCalledWith('https://chat.example.com', true, undefined, 'my-secret');
    });

    it('blocks redirect-to-existing-session switch when an HTTP redirect resolves to a stored HTTPS session and EMM tightens to HTTPS during getActiveServerUrl', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());
        const emitSpy = jest.spyOn(DeviceEventEmitter, 'emit');

        // Start unrestricted: scanned scheme-less URL redirects to http://chat.example.com,
        // while DatabaseManager.searchUrl matches an already-stored https://chat.example.com session.
        jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'http://chat.example.com'});
        searchUrlSpy.mockImplementation((target: string) => (target.includes('http://chat.example.com') ? 'https://chat.example.com' : undefined));

        let resolveActiveUrl!: (val: string) => void;
        jest.mocked(getActiveServerUrl).mockImplementationOnce(() => new Promise((resolve) => {
            resolveActiveUrl = resolve;
        }));

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'chat.example.com/landing');

        // Policy tightens to require HTTPS while getActiveServerUrl is pending:
        // stored session https://chat.example.com matches policy, but headRequest.url http://chat.example.com violates it.
        jest.mocked(Emm.getManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://chat.example.com',
        });

        await act(async () => {
            resolveActiveUrl('https://other.example.com');
            await Promise.resolve();
        });

        await waitFor(() => {
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
        });
        expect(setActiveDbSpy).not.toHaveBeenCalled();
        expect(emitSpy).not.toHaveBeenCalledWith(Events.ACTIVE_SERVER_CHANGED, expect.anything());
        expect(WebsocketManager.initializeClient).not.toHaveBeenCalled();
        expect(navigateToRoot).not.toHaveBeenCalled();
        emitSpy.mockRestore();
        alertSpy.mockRestore();
    });

    it('does not initialize websocket or navigate when a rolled-back DB switch is followed by EMM relaxing before setActiveServerDatabase returns', async () => {
        const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(jest.fn());

        searchUrlSpy.mockReturnValue('https://chat.example.com');
        jest.mocked(getActiveServerUrl).mockResolvedValueOnce('https://other.example.com');
        setActiveDbSpy.mockImplementationOnce(async (_url, options) => {
            // Simulate EMM tightening during the DB write so shouldActivate returns false,
            // then relaxing again before setActiveServerDatabase returns to the caller.
            jest.mocked(Emm.getManagedConfig).mockReturnValue({
                allowOtherServers: 'false',
                serverUrl: 'https://corp.example.com',
            });
            expect(options?.shouldActivate?.()).toBe(false);
            jest.mocked(Emm.getManagedConfig).mockReturnValue({});
        });

        const {getByTestId} = renderWithIntl(
            <Server
                isModal={true}
                launchType={Launch.AddServer}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('server_form.scan_qr.button'));
        await scanAndDismissOnIos(getByTestId, 'https://chat.example.com/landing');

        await waitFor(() => {
            expect(setActiveDbSpy).toHaveBeenCalledWith('https://chat.example.com', expect.objectContaining({
                shouldActivate: expect.any(Function),
            }));
        });
        expect(WebsocketManager.initializeClient).not.toHaveBeenCalled();
        expect(navigateToRoot).not.toHaveBeenCalled();
        alertSpy.mockRestore();
    });
});
