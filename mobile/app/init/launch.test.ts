// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm from '@mattermost/react-native-emm';
import {Alert, Linking} from 'react-native';
import {Notifications} from 'react-native-notifications';

import {switchToChannelById} from '@actions/remote/channel';
import {appEntry} from '@actions/remote/entry';
import LocalConfig from '@assets/config.json';
import {DeepLink, Launch, Sso} from '@constants';
import DatabaseManager from '@database/manager';
import {getActiveServerUrl, getAllServerCredentials, getServerCredentials} from '@init/credentials';
import {getLastViewedChannelIdAndServer, getLastViewedTeamIdAndServer, getOnboardingViewed} from '@queries/app/global';
import {getActiveServer, getAllServers, getServer} from '@queries/app/servers';
import {getThemeForCurrentTeam} from '@queries/servers/preference';
import {queryMyTeams} from '@queries/servers/team';
import {handleDeepLink} from '@utils/deep_link';

import {determineInitialExpoRoute, determineRouteFromLaunchProps} from './launch';

import type ServersModel from '@typings/database/models/app/servers';
import type {LaunchProps} from '@typings/launch';

jest.mock('@actions/remote/channel');
jest.mock('@actions/remote/entry');
jest.mock('@init/credentials');
jest.mock('@queries/app/global');
jest.mock('@queries/app/servers');
jest.mock('@queries/servers/preference');
jest.mock('@queries/servers/team');
jest.mock('@store/ephemeral_store');
jest.mock('@utils/deep_link', () => ({
    ...jest.requireActual('@utils/deep_link'),
    handleDeepLink: jest.fn(),
}));

describe('determineRouteFromLaunchProps', () => {
    const serverUrl = 'https://server-1.com';
    const props: LaunchProps = {launchType: Launch.Normal, serverUrl, coldStart: false};

    beforeEach(() => {
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token1'} as ServerCredential);
        jest.mocked(getThemeForCurrentTeam).mockResolvedValue(undefined);
    });

    it('should route to home without querying team count when a last viewed team matches the server on a zero persistence server', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: 'zero-persistence'} as unknown as ServersModel);
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue({server_url: serverUrl, team_id: 'team1'});

        const result = await determineRouteFromLaunchProps(props);

        expect(result).toEqual({route: '/(authenticated)/(home)', params: props});
        expect(queryMyTeams).not.toHaveBeenCalled();
    });

    it('should query team count instead of trusting a cached last viewed team on a non-zero-persistence server', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: 'default'} as unknown as ServersModel);
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue({server_url: serverUrl, team_id: 'team1'});
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([])} as unknown as ReturnType<typeof queryMyTeams>);

        const result = await determineRouteFromLaunchProps(props);

        expect(result).toEqual({route: '/(authenticated)/select_team', params: props});
    });

    it('should route to select_team when there is no last viewed team and the user has not joined any team', async () => {
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue(undefined);
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([])} as unknown as ReturnType<typeof queryMyTeams>);

        const result = await determineRouteFromLaunchProps(props);

        expect(result).toEqual({route: '/(authenticated)/select_team', params: props});
    });

    it('should route to home when there is no last viewed team but the user has already joined a team', async () => {
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue(undefined);
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([{id: 'team1'}])} as unknown as ReturnType<typeof queryMyTeams>);

        const result = await determineRouteFromLaunchProps(props);

        expect(result).toEqual({route: '/(authenticated)/(home)', params: props});
    });

    it('should pass the last viewed channel to appEntry on a zero persistence cold start', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: 'zero-persistence'} as unknown as ServersModel);
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue({server_url: serverUrl, team_id: 'team1'});
        jest.mocked(getLastViewedChannelIdAndServer).mockResolvedValue({server_url: serverUrl, channel_id: 'channel1'});

        await determineRouteFromLaunchProps({...props, coldStart: true});

        expect(appEntry).toHaveBeenCalledWith(serverUrl, {teamId: 'team1', channelId: 'channel1'});
    });

    it('should switch to the last viewed channel immediately on a non-zero-persistence cold start', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: 'default'} as unknown as ServersModel);
        jest.mocked(getLastViewedChannelIdAndServer).mockResolvedValue({server_url: serverUrl, channel_id: 'channel1'});
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([{id: 'team1'}])} as unknown as ReturnType<typeof queryMyTeams>);

        await determineRouteFromLaunchProps({...props, coldStart: true});

        expect(switchToChannelById).toHaveBeenCalledWith(serverUrl, 'channel1');
        expect(appEntry).toHaveBeenCalledWith(serverUrl, undefined);
    });
});

describe('determineInitialExpoRoute', () => {
    it('should launch normally when the initial URL is an SSO callback', async () => {
        jest.mocked(getActiveServer).mockResolvedValue(undefined);
        Notifications.getInitialNotification = jest.fn().mockResolvedValue(undefined);
        jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(`${Sso.REDIRECT_URL_SCHEME_DEV}callback?MMAUTHTOKEN=token`);
        jest.mocked(getServerCredentials).mockResolvedValue(null);

        const result = await determineInitialExpoRoute();

        expect(result.params).toEqual(expect.objectContaining({launchType: Launch.Normal, coldStart: true}));
    });

    it('should launch normally when the initial URL is an uppercase SSO callback', async () => {
        jest.mocked(getActiveServer).mockResolvedValue(undefined);
        Notifications.getInitialNotification = jest.fn().mockResolvedValue(undefined);
        jest.spyOn(Linking, 'getInitialURL').mockResolvedValue(`${Sso.REDIRECT_URL_SCHEME.toUpperCase()}callback?MMAUTHTOKEN=token`);
        jest.mocked(getServerCredentials).mockResolvedValue(null);

        const result = await determineInitialExpoRoute();

        expect(result.params).toEqual(expect.objectContaining({launchType: Launch.Normal, coldStart: true}));
    });
});

describe('determineInitialExpoRoute with a mobile QR login deep link', () => {
    const token = 'a'.repeat(64);
    const qrUrl = `bettermost://qr.example.com/login/mobile_qr?t=${token}`;
    let searchUrlSpy: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(Linking.getInitialURL).mockResolvedValue(qrUrl);
        jest.mocked(getActiveServer).mockResolvedValue(undefined);
        jest.mocked(getAllServerCredentials).mockResolvedValue([]);
        jest.mocked(getAllServers).mockResolvedValue([]);
        jest.mocked(getServer).mockResolvedValue(undefined);
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue(undefined);
        jest.mocked(getThemeForCurrentTeam).mockResolvedValue(undefined);
        searchUrlSpy = jest.spyOn(DatabaseManager, 'searchUrl').mockReturnValue(undefined);
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([{id: 'team1'}])} as unknown as ReturnType<typeof queryMyTeams>);
    });

    afterEach(() => {
        searchUrlSpy.mockRestore();
    });

    it('should go to the app of the new server without handling the link again after a successful login', async () => {
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: true});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://qr.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'session-token'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(handleDeepLink).toHaveBeenCalledWith(expect.objectContaining({type: DeepLink.MobileQrLogin, data: {serverUrl: 'qr.example.com', token}}));
        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params).toEqual(expect.objectContaining({launchType: Launch.Normal, serverUrl: 'https://qr.example.com', coldStart: false}));
        expect(result.params.extra).toBeUndefined();
        expect(result.params.launchError).toBeFalsy();
        expect(appEntry).not.toHaveBeenCalled();
    });

    it('should run appEntry via coldStart when QR login succeeds but post-login entry failed', async () => {
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: true, needsEntry: true});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://qr.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'session-token'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params).toEqual(expect.objectContaining({launchType: Launch.Normal, serverUrl: 'https://qr.example.com', coldStart: true}));
        expect(appEntry).toHaveBeenCalledWith('https://qr.example.com', undefined);
    });

    it('should show the server screen without an invalid link error when the code was rejected or the user cancelled', async () => {
        jest.mocked(handleDeepLink).mockResolvedValue({error: true, alertShown: true});
        jest.mocked(getActiveServerUrl).mockResolvedValue(undefined);
        jest.mocked(getServerCredentials).mockResolvedValue(null);

        const result = await determineInitialExpoRoute();

        expect(result.route).toBe('/(unauthenticated)/server');
        expect(result.params.launchType).toBe(Launch.Normal);
        expect(result.params.extra).toBeUndefined();
        expect(result.params.launchError).toBeFalsy();
    });

    it('should keep the existing session and the normal launch when already signed in to the server', async () => {
        searchUrlSpy.mockReturnValue('https://qr.example.com');
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: false});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://other.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(result.params).toEqual(expect.objectContaining({launchType: Launch.Normal, serverUrl: 'https://other.example.com', coldStart: true}));
        expect(result.params.extra).toBeUndefined();
        expect(appEntry).toHaveBeenCalledWith('https://other.example.com', undefined);
    });

    it('should fall through to normal active-server cold-start launch when an alias QR link resolves to an already signed-in server', async () => {
        const aliasUrl = `bettermost://alias.example.com/login/mobile_qr?t=${token}`;
        jest.mocked(Linking.getInitialURL).mockResolvedValue(aliasUrl);
        searchUrlSpy.mockReturnValue(undefined);
        jest.mocked(handleDeepLink).mockResolvedValue({error: false, signedIn: false});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://chat.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(handleDeepLink).toHaveBeenCalledWith(expect.objectContaining({type: DeepLink.MobileQrLogin, data: {serverUrl: 'alias.example.com', token}}));
        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params).toEqual(expect.objectContaining({launchType: Launch.Normal, serverUrl: 'https://chat.example.com', coldStart: true}));
        expect(result.params.extra).toBeUndefined();
        expect(appEntry).toHaveBeenCalledWith('https://chat.example.com', undefined);
    });
});

describe('determineInitialExpoRoute with a Server onboarding deep link', () => {
    let searchUrlSpy: jest.SpyInstance;
    let setActiveSpy: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(getActiveServer).mockResolvedValue(undefined);
        jest.mocked(getAllServerCredentials).mockResolvedValue([]);
        jest.mocked(getAllServers).mockResolvedValue([]);
        jest.mocked(getServer).mockResolvedValue(undefined);
        jest.mocked(getLastViewedTeamIdAndServer).mockResolvedValue(undefined);
        jest.mocked(getThemeForCurrentTeam).mockResolvedValue(undefined);
        searchUrlSpy = jest.spyOn(DatabaseManager, 'searchUrl').mockReturnValue(undefined);
        setActiveSpy = jest.spyOn(DatabaseManager, 'setActiveServerDatabase').mockResolvedValue(undefined);
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([{id: 'team1'}])} as unknown as ReturnType<typeof queryMyTeams>);
    });

    afterEach(() => {
        searchUrlSpy.mockRestore();
        setActiveSpy.mockRestore();
    });

    it('should route to unauthenticated server screen with parsed landing deep link when no server is signed in', async () => {
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://chat.example.com/subpath/landing');
        jest.mocked(getActiveServerUrl).mockResolvedValue('');
        jest.mocked(getServerCredentials).mockResolvedValue(null);

        const result = await determineInitialExpoRoute();

        expect(result.route).toBe('/(unauthenticated)/server');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.DeepLink,
            coldStart: true,
            extra: {
                type: DeepLink.Server,
                url: 'bettermost://chat.example.com/subpath/landing',
                data: {serverUrl: 'chat.example.com/subpath'},
            },
        }));
    });

    it('should strip signup_user_complete from cold-start Server deep link', async () => {
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://chat.example.com/signup_user_complete/?id=abc123');
        jest.mocked(getActiveServerUrl).mockResolvedValue('');
        jest.mocked(getServerCredentials).mockResolvedValue(null);

        const result = await determineInitialExpoRoute();

        expect(result.route).toBe('/(unauthenticated)/server');
        expect(result.params.extra).toEqual({
            type: DeepLink.Server,
            url: 'bettermost://chat.example.com/signup_user_complete/?id=abc123',
            data: {serverUrl: 'chat.example.com'},
        });
    });

    it('should cleanly switch to an already-added inactive server on cold start without opening Add Server', async () => {
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://chat.example.com/landing');
        searchUrlSpy.mockReturnValue('https://chat.example.com');
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://other.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-b'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).toHaveBeenCalledWith('https://chat.example.com');
        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.Normal,
            serverUrl: 'https://chat.example.com',
            coldStart: true,
        }));
        expect(result.params.extra).toBeUndefined();
    });

    it('should open an already-active server directly on cold start without calling setActiveServerDatabase', async () => {
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://chat.example.com/landing');
        searchUrlSpy.mockReturnValue('https://chat.example.com');
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://chat.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-a'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).not.toHaveBeenCalled();
        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.Normal,
            serverUrl: 'https://chat.example.com',
            coldStart: true,
        }));
        expect(result.params.extra).toBeUndefined();
    });

    it('should block cold switch to a previously signed-in server that violates EMM allowOtherServers', async () => {
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        const alertSpy = jest.spyOn(Alert, 'alert');
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://disallowed.example.com/landing');
        searchUrlSpy.mockReturnValue('https://disallowed.example.com');
        const activeDbSpy = jest.spyOn(DatabaseManager, 'getActiveServerUrl').mockResolvedValue('https://allowed.example.com');
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://allowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://allowed.example.com', token: 'token-allowed', userId: 'u1'},
            {serverUrl: 'https://disallowed.example.com', token: 'token-disallowed', userId: 'u2'},
        ]);
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-allowed'} as ServerCredential);

        try {
            const result = await determineInitialExpoRoute();

            expect(setActiveSpy).not.toHaveBeenCalled();
            expect(alertSpy).toHaveBeenCalledWith(
                '',
                'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            );
            expect(result.route).toBe('/(authenticated)/(home)');
            expect(result.params).toEqual(expect.objectContaining({
                launchType: Launch.Normal,
                serverUrl: 'https://allowed.example.com',
            }));
            expect(result.params.extra).toBeUndefined();
        } finally {
            activeDbSpy.mockRestore();
            emmSpy.mockRestore();
        }
    });

    it('should preserve DeepLink.Server launch props when active account has zero teams and routes to select_team', async () => {
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://new.example.com/landing');
        searchUrlSpy.mockReturnValue(undefined);
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://existing.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://existing.example.com', token: 'token-existing', userId: 'u1'},
        ]);
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-existing'} as ServerCredential);
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([])} as unknown as ReturnType<typeof queryMyTeams>);

        const result = await determineInitialExpoRoute();

        expect(result.route).toBe('/(authenticated)/select_team');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.DeepLink,
            serverUrl: 'https://existing.example.com',
            extra: {
                type: DeepLink.Server,
                url: 'bettermost://new.example.com/landing',
                data: {serverUrl: 'new.example.com'},
            },
        }));
    });

    it('should route directly to unauthenticated server screen for an allowed onboarding link when only a disallowed server is active', async () => {
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://allowed.example.com/landing');
        searchUrlSpy.mockReturnValue(undefined);
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://disallowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://disallowed.example.com', token: 'token-disallowed', userId: 'u1'},
        ]);
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-disallowed'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).not.toHaveBeenCalled();
        expect(appEntry).not.toHaveBeenCalled();
        expect(result.route).toBe('/(unauthenticated)/server');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.DeepLink,
            serverUrl: undefined,
            extra: {
                type: DeepLink.Server,
                url: 'bettermost://allowed.example.com/landing',
                data: {serverUrl: 'allowed.example.com'},
            },
        }));
        emmSpy.mockRestore();
    });

    it('should route to unauthenticated server screen on cold-start EMM denial when stored credentials exist only for a disallowed server', async () => {
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://disallowed.example.com/landing');
        searchUrlSpy.mockImplementation((target: string) => (target === 'disallowed.example.com' ? 'https://disallowed.example.com' : undefined));
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://disallowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://disallowed.example.com', token: 'token-disallowed', userId: 'u1'},
        ]);
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-disallowed'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).not.toHaveBeenCalled();
        expect(result.route).toBe('/(unauthenticated)/server');
        expect(result.params.serverUrl).toBeUndefined();
        expect(result.params.launchType).toBe(Launch.DeepLink);
        emmSpy.mockRestore();
    });

    it('should switch to an already-signed-in allowed managed server even when managed serverUrl has a trailing slash and active server is disallowed', async () => {
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://Allowed.Example.com/',
        });
        const alertSpy = jest.spyOn(Alert, 'alert');
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://disallowed.example.com/landing');
        searchUrlSpy.mockImplementation((target: string) => (target === 'disallowed.example.com' ? 'https://disallowed.example.com' : undefined));
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://disallowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://disallowed.example.com', token: 'token-disallowed', userId: 'u1'},
            {serverUrl: 'https://allowed.example.com', token: 'token-allowed', userId: 'u2'},
        ]);
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-allowed'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).toHaveBeenCalledWith('https://allowed.example.com');
        expect(alertSpy).toHaveBeenCalled();
        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.Normal,
            serverUrl: 'https://allowed.example.com',
        }));
        expect(result.params.extra).toBeUndefined();
        emmSpy.mockRestore();
    });

    it('should clear MagicLink launch props after successful sign-in so SelectTeam never replays it', async () => {
        const token = 'b'.repeat(64);
        jest.mocked(Linking.getInitialURL).mockResolvedValue(`bettermost://chat.example.com/login/one_time_link?t=${token}`);
        jest.mocked(handleDeepLink).mockResolvedValue({error: false});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://chat.example.com');
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'session-token'} as ServerCredential);
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([])} as unknown as ReturnType<typeof queryMyTeams>);

        const result = await determineInitialExpoRoute();

        expect(result.route).toBe('/(authenticated)/select_team');
        expect(result.params).toEqual(expect.objectContaining({
            launchType: Launch.Normal,
            coldStart: false,
            serverUrl: 'https://chat.example.com',
        }));
        expect(result.params.extra).toBeUndefined();
        expect(appEntry).not.toHaveBeenCalled();
    });

    it('should re-read live EMM policy after credential and activation reads so a newly disallowed server is rejected', async () => {
        let managedConfig: ManagedConfig = {
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        };
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockImplementation(() => managedConfig);
        const activeDbSpy = jest.spyOn(DatabaseManager, 'getActiveServerUrl').mockResolvedValue('https://disallowed.example.com');
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://disallowed.example.com/landing');
        searchUrlSpy.mockReturnValue('https://disallowed.example.com');
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://disallowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://allowed.example.com', token: 'token-allowed', userId: 'u2'},
        ]);
        setActiveSpy.mockImplementationOnce(async () => {
            // Policy tightens while database activation is in flight.
            managedConfig = {
                allowOtherServers: 'false',
                serverUrl: 'https://new-managed.example.com',
            };
        });

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).toHaveBeenCalledWith('https://allowed.example.com');
        expect(result.route).toBe('/(unauthenticated)/server');
        expect(result.params.serverUrl).toBeUndefined();
        activeDbSpy.mockRestore();
        emmSpy.mockRestore();
    });

    it('should activate the database when preferredServerUrl came from keychain fallback and DatabaseManager has no active server', async () => {
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        const activeDbSpy = jest.spyOn(DatabaseManager, 'getActiveServerUrl').mockResolvedValue(undefined);
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://disallowed.example.com/landing');
        searchUrlSpy.mockReturnValue(undefined);
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://allowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://allowed.example.com', token: 'token-allowed', userId: 'u2'},
        ]);
        jest.mocked(getServerCredentials).mockResolvedValue({token: 'token-allowed'} as ServerCredential);

        const result = await determineInitialExpoRoute();

        expect(setActiveSpy).toHaveBeenCalledWith('https://allowed.example.com');
        expect(result.route).toBe('/(authenticated)/(home)');
        expect(result.params.serverUrl).toBe('https://allowed.example.com');
        activeDbSpy.mockRestore();
        emmSpy.mockRestore();
    });

    it('should route an allowed DeepLink.Server with no qualifying credentials straight to /(unauthenticated)/server even when onboarding is unviewed', async () => {
        const prevShowOnboarding = LocalConfig.ShowOnboarding;
        (LocalConfig as {ShowOnboarding: boolean}).ShowOnboarding = true;
        jest.mocked(getOnboardingViewed).mockResolvedValue(false);
        const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://allowed.example.com/landing');
        searchUrlSpy.mockReturnValue(undefined);
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://disallowed.example.com');
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://disallowed.example.com', token: 'token-disallowed', userId: 'u1'},
        ]);

        try {
            const result = await determineInitialExpoRoute();

            expect(result.route).toBe('/(unauthenticated)/server');
            expect(result.params.launchType).toBe(Launch.DeepLink);
            expect(result.params.serverUrl).toBeUndefined();
            expect(result.params.extra).toEqual(expect.objectContaining({
                type: DeepLink.Server,
                data: {serverUrl: 'allowed.example.com'},
            }));
        } finally {
            (LocalConfig as {ShowOnboarding: boolean}).ShowOnboarding = prevShowOnboarding;
            emmSpy.mockRestore();
        }
    });

    it('should preserve DeepLink.Server and route straight to /(unauthenticated)/server when searchUrl matches a known server with missing credentials and onboarding is unviewed', async () => {
        const prevShowOnboarding = LocalConfig.ShowOnboarding;
        (LocalConfig as {ShowOnboarding: boolean}).ShowOnboarding = true;
        jest.mocked(getOnboardingViewed).mockResolvedValue(false);
        jest.mocked(Linking.getInitialURL).mockResolvedValue('bettermost://known.example.com/landing');
        searchUrlSpy.mockReturnValue('https://known.example.com');
        jest.mocked(getActiveServerUrl).mockResolvedValue(undefined);
        jest.mocked(getServerCredentials).mockResolvedValue(null);
        jest.mocked(getAllServerCredentials).mockResolvedValue([]);

        try {
            const result = await determineInitialExpoRoute();

            expect(setActiveSpy).not.toHaveBeenCalled();
            expect(result.route).toBe('/(unauthenticated)/server');
            expect(result.params.launchType).toBe(Launch.DeepLink);
            expect(result.params.serverUrl).toBeUndefined();
            expect(result.params.extra).toEqual(expect.objectContaining({
                type: DeepLink.Server,
                data: {serverUrl: 'known.example.com'},
            }));
        } finally {
            (LocalConfig as {ShowOnboarding: boolean}).ShowOnboarding = prevShowOnboarding;
        }
    });
});
