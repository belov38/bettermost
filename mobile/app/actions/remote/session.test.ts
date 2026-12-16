// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm from '@mattermost/react-native-emm';
import {createIntl} from 'react-intl';
import {Alert, DeviceEventEmitter, Platform} from 'react-native';

import {cancelSessionNotification, findSession} from '@actions/local/session';
import {doPing} from '@actions/remote/general';
import {HEADER_AUTH} from '@client/rest/constants';
import {Events} from '@constants';
import {GLOBAL_IDENTIFIERS, SYSTEM_IDENTIFIERS} from '@constants/database';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import WebsocketManager from '@managers/websocket_manager';
import {getDeviceToken} from '@queries/app/global';
import TestHelper from '@test/test_helper';
import {logWarning} from '@utils/log';
import {getServerUrlAfterRedirect} from '@utils/url';

import {
    addPushProxyVerificationStateFromLogin,
    forceLogoutIfNecessary,
    fetchSessions,
    getMobileQrLoginPreview,
    login,
    logout,
    magicLinkLogin,
    mobileQrLogin,
    nativeEntraLogin,
    scheduleSessionNotification,
    sendPasswordResetEmail,
    ssoLogin,
    ssoLoginWithCodeExchange,
} from './session';

import type ServerDataOperator from '@database/operator/server_data_operator';
import type {LoginArgs} from '@typings/database/database';
import type SystemModel from '@typings/database/models/servers/system';

const intl = createIntl({
    locale: 'en',
    messages: {},
});

const serverUrl = 'baseHandler.test.com';
let operator: ServerDataOperator;

const user1 = TestHelper.fakeUser({id: 'userid1', username: 'user1', email: 'user1@mattermost.com', roles: ''});

const session1 = {id: 'sessionid1', user_id: user1.id, device_id: 'deviceid', props: {csrf: 'csrfid'}} as Session;

const throwFunc = () => {
    throw Error('error');
};

const mockClient = {
    login: jest.fn(() => user1),
    loginByIntune: jest.fn().mockResolvedValue(user1),
    loginByMagicLinkLogin: jest.fn(),
    loginByMobileQrToken: jest.fn(),
    getMobileQrLoginPreview: jest.fn(),
    setCSRFToken: jest.fn(),
    setClientCredentials: jest.fn(),
    getClientConfigOld: jest.fn(() => ({})),
    getClientLicenseOld: jest.fn(() => ({})),
    getSessions: jest.fn(() => [session1]),
    sendPasswordResetEmail: jest.fn(() => ({status: 200})),
    getMe: jest.fn(() => user1),
    logout: jest.fn(),
    exchangeSsoLoginCode: jest.fn(async () => ({token: 'exchangedtoken', csrf: 'exchangedcsrf'})),
    setExtraSessionProps: jest.fn().mockResolvedValue({}),
};

const mockWebsocketClient = {
    close: jest.fn(),
};

let mockGetPushProxyVerificationState: jest.Mock;
jest.mock('@store/ephemeral_store', () => {
    const original = jest.requireActual('@store/ephemeral_store');
    mockGetPushProxyVerificationState = jest.fn(() => 'verified');
    return {
        ...original,
        getPushProxyVerificationState: mockGetPushProxyVerificationState,
        clearPendingPreauthSecret: jest.fn(),
    };
});

jest.mock('@queries/app/global', () => {
    const original = jest.requireActual('@queries/app/global');
    return {
        ...original,
        getDeviceToken: jest.fn().mockResolvedValue('apple_rn-v2:standard-token'),
        getVoIPDeviceToken: jest.fn().mockResolvedValue('apple_rn-v2:voip-token'),
    };
});

let mockFetch: jest.Mock;
jest.mock('@react-native-community/netinfo', () => {
    const original = jest.requireActual('@react-native-community/netinfo');
    mockFetch = jest.fn(() => ({isInternetReachable: true}));
    return {
        ...original,
        fetch: mockFetch,
    };
});

let mockCancelLocalNotification: jest.Mock;
jest.mock('react-native-notifications', () => {
    const original = jest.requireActual('react-native-notifications');
    mockCancelLocalNotification = jest.fn();
    return {
        ...original,
        Notifications: {
            ...original.Notifications,
            cancelLocalNotification: mockCancelLocalNotification,
        },
    };
});

let mockGetCSRFFromCookie: jest.Mock;
jest.mock('@utils/security', () => {
    const original = jest.requireActual('@utils/security');
    mockGetCSRFFromCookie = jest.fn(() => 'csrfid');
    return {
        ...original,
        getCSRFFromCookie: mockGetCSRFFromCookie,
    };
});

jest.mock('@actions/remote/general', () => ({
    doPing: jest.fn(),
}));

jest.mock('@utils/url', () => ({
    ...jest.requireActual('@utils/url'),
    getServerUrlAfterRedirect: jest.fn(),
}));

jest.mock('@utils/log', () => {
    const original = jest.requireActual('@utils/log');
    return {
        ...original,
        logWarning: jest.fn(),
    };
});

describe('Session Actions', () => {
    beforeAll(() => {
    // @ts-ignore
        NetworkManager.getClient = () => mockClient;

        // @ts-ignore
        WebsocketManager.getClient = () => mockWebsocketClient;
    });

    beforeEach(async () => {
        await DatabaseManager.init([serverUrl]);
        operator = DatabaseManager.serverDatabases[serverUrl]!.operator;
    });

    afterEach(async () => {
        await DatabaseManager.destroyServerDatabase(serverUrl);
    });

    describe('sessions', () => {
        it('addPushProxyVerificationStateFromLogin - handle not found database', async () => {
            const result = await addPushProxyVerificationStateFromLogin('foo');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('addPushProxyVerificationStateFromLogin - no verification', async () => {
            mockGetPushProxyVerificationState.mockImplementationOnce(() => '');
            const result = await addPushProxyVerificationStateFromLogin(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('addPushProxyVerificationStateFromLogin - base case', async () => {
            const result = await addPushProxyVerificationStateFromLogin(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('forceLogoutIfNecessary - handle not found database', async () => {
            const result = await forceLogoutIfNecessary('foo', {});
            expect(result).toBeDefined();
            expect(result.error).toBeTruthy();
            expect(result.logout).toBe(false);
        });

        it('forceLogoutIfNecessary - logout expected from 401', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});

            const result = await forceLogoutIfNecessary(serverUrl, {status_code: 401, url: '/api/v4/users/me'});
            expect(result).toBeDefined();
            expect(result.error).toBeNull();
            expect(result.logout).toBe(true);
        });

        it('forceLogoutIfNecessary - logout not expected', async () => {
            await operator.handleSystem({systems: [{id: SYSTEM_IDENTIFIERS.CURRENT_USER_ID, value: user1.id}], prepareRecordsOnly: false});

            const result = await forceLogoutIfNecessary(serverUrl, {status_code: 500, url: '/api/v4/users/me'});
            expect(result).toBeDefined();
            expect(result.error).toBeNull();
            expect(result.logout).toBe(false);
        });

        it('fetchSessions - handle error', async () => {
            mockClient.getSessions.mockImplementationOnce(jest.fn(throwFunc));
            const result = await fetchSessions('foo', '');
            expect(result).toBeUndefined();
        });

        it('fetchSessions - handle client error', async () => {
            jest.spyOn(NetworkManager, 'getClient').mockImplementationOnce(throwFunc);

            const result = await fetchSessions(serverUrl, user1.id);
            expect(result).toBeUndefined();
        });

        it('fetchSessions - base case', async () => {
            const result = await fetchSessions(serverUrl, user1.id);
            expect(result).toBeDefined();
            expect(result?.length).toBe(1);
        });

        it('login - base case', async () => {
            const result = await login(serverUrl, {config: {DiagnosticId: 'diagnosticid'}} as LoginArgs);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
            expect(result.failed).toBe(false);
        });

        it('login - handle throw on login request', async () => {
            mockClient.login.mockImplementationOnce(jest.fn(throwFunc));

            const result = await login(serverUrl, {config: {DiagnosticId: 'diagnosticid'}} as LoginArgs);
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
            expect(result.failed).toBe(true);
        });

        it('login - handle throw after login request', async () => {
            jest.spyOn(DatabaseManager, 'setActiveServerDatabase').mockImplementationOnce(throwFunc);

            const result = await login(serverUrl, {config: {DiagnosticId: 'diagnosticid'}} as LoginArgs);
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
            expect(result.failed).toBe(false);
        });

        it('login - omits rustore_rn-v2 from pre-auth login for older server compatibility and attaches post-login', async () => {
            jest.mocked(getDeviceToken).mockResolvedValue('rustore_rn-v2:vendor-tok-1');
            mockClient.setExtraSessionProps.mockRejectedValueOnce({
                status_code: 400,
                server_error_id: 'api.user.attach_device_id.invalid_device_id.app_error',
            });

            const result = await login(serverUrl, {config: {DiagnosticId: 'diagnosticid'}} as LoginArgs);

            expect(result.failed).toBe(false);
            expect(result.error).toBeUndefined();
            expect(mockClient.login).toHaveBeenCalledWith(
                undefined,
                undefined,
                undefined,
                '',
                'apple_rn-v2:voip-token',
                false,
            );
            expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                'rustore_rn-v2:vendor-tok-1',
                expect.any(Boolean),
                expect.anything(),
                'apple_rn-v2:voip-token',
                undefined,
            );
            jest.mocked(getDeviceToken).mockResolvedValue('apple_rn-v2:standard-token');
        });

        it('login - preserves legacy android_rn-v2 device token in pre-auth login', async () => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('android_rn-v2:fcm-tok-1');

            const result = await login(serverUrl, {config: {DiagnosticId: 'diagnosticid'}} as LoginArgs);

            expect(result.failed).toBe(false);
            expect(mockClient.login).toHaveBeenCalledWith(
                undefined,
                undefined,
                undefined,
                'android_rn-v2:fcm-tok-1',
                'apple_rn-v2:voip-token',
                false,
            );
        });

        it('login - rotates Android session epoch BEFORE loginEntry / first-connect sync', async () => {
            const {NativeModules} = require('react-native');
            const PerformanceMetricsManager = require('@managers/performance_metrics_manager').default;
            const savedPlatform = Platform.OS;
            const savedModule = NativeModules.AndroidPushProvider;
            const order: string[] = [];

            const loginEntryMarkerSpy = jest.spyOn(PerformanceMetricsManager, 'skipLoadMetric').mockImplementation(() => {
                order.push('loginEntry');
            });

            try {
                Platform.OS = 'android';
                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    rotateServerSessionEpoch: jest.fn(async () => {
                        order.push('rotateServerSessionEpoch');
                        return 2;
                    }),
                    clearDeferredSyncForServer: jest.fn(async () => {
                        order.push('clearDeferredSyncForServer');
                        return true;
                    }),
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };

                const result = await login(serverUrl, {config: {DiagnosticId: 'diagnosticid'}} as LoginArgs);
                expect(result.failed).toBe(false);
                expect(order).toEqual(['rotateServerSessionEpoch', 'clearDeferredSyncForServer', 'loginEntry']);
            } finally {
                loginEntryMarkerSpy.mockRestore();
                Platform.OS = savedPlatform;
                NativeModules.AndroidPushProvider = savedModule;
            }
        });

        it('cancelSessionNotification - handle not found database', async () => {
            const result = await cancelSessionNotification('foo');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('cancelSessionNotification - base case', async () => {
            await operator.handleSystem({
                systems: [{
                    id: SYSTEM_IDENTIFIERS.SESSION_EXPIRATION,
                    value: {
                        id: 'sessionid1',
                        notificationId: 'notificationid',
                        expiresAt: 123,
                    },
                }],
                prepareRecordsOnly: false,
            });

            const result = await cancelSessionNotification(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('cancelSessionNotification - no expired session', async () => {
            const result = await cancelSessionNotification(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('scheduleSessionNotification - handle not found database', async () => {
            const result = await scheduleSessionNotification('foo');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('scheduleSessionNotification - base case', async () => {
            await operator.handleSystem({
                systems: [{
                    id: SYSTEM_IDENTIFIERS.SESSION_EXPIRATION,
                    value: {
                        id: 'sessionid1',
                        notificationId: 'notificationid',
                        expiresAt: 123,
                    },
                }],
                prepareRecordsOnly: false,
            });

            const result = await scheduleSessionNotification(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('scheduleSessionNotification - no session', async () => {
            mockClient.getSessions.mockImplementationOnce(() => []);
            const result = await scheduleSessionNotification(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('scheduleSessionNotification - null sessions', async () => {
            mockClient.getSessions.mockImplementationOnce(() => null as any);
            const result = await scheduleSessionNotification(serverUrl);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
        });

        it('sendPasswordResetEmail - handle error', async () => {
            mockClient.sendPasswordResetEmail.mockImplementationOnce(jest.fn(throwFunc));
            const result = await sendPasswordResetEmail('foo', '');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
        });

        it('sendPasswordResetEmail - base case', async () => {
            const result = await sendPasswordResetEmail(serverUrl, user1.email);
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(200);
        });

        it('ssoLogin - handle error', async () => {
            mockClient.getMe.mockImplementationOnce(jest.fn(throwFunc));
            const result = await ssoLogin('foo', '', '', '', '');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
            expect(result.failed).toBe(true);
        });

        it('ssoLogin - base case', async () => {
            const result = await ssoLogin(serverUrl, 'servername', 'diagnosticid', 'authtoken', 'csrftoken');
            expect(result).toBeDefined();
            expect(result.error).toBeUndefined();
            expect(result.failed).toBe(false);
        });

        it('ssoLogin - handle throw after login request', async () => {
            jest.spyOn(DatabaseManager, 'setActiveServerDatabase').mockImplementationOnce(throwFunc);

            const result = await ssoLogin(serverUrl, 'servername', 'diagnosticid', 'authtoken', 'csrftoken');
            expect(result).toBeDefined();
            expect(result.error).toBeDefined();
            expect(result.failed).toBe(false);
        });

        it('ssoLoginWithCodeExchange - base case', async () => {
            const challenge = {codeVerifier: 'verifier', state: 'state'};
            const result = await ssoLoginWithCodeExchange(serverUrl, 'servername', 'diagnosticid', 'logincode', challenge, 'preauth');
            expect(result.error).toBeUndefined();
            expect(result.failed).toBe(false);
            expect(mockClient.exchangeSsoLoginCode).toHaveBeenCalledWith('logincode', 'verifier', 'state');
            expect(mockClient.setClientCredentials).toHaveBeenCalledWith('exchangedtoken', 'preauth');
            expect(mockClient.setCSRFToken).toHaveBeenCalledWith('exchangedcsrf');
        });

        it('ssoLoginWithCodeExchange - handle rejected code exchange', async () => {
            const exchangeError = new Error('Invalid or expired login code');
            mockClient.exchangeSsoLoginCode.mockRejectedValueOnce(exchangeError);

            const result = await ssoLoginWithCodeExchange(serverUrl, 'servername', 'diagnosticid', 'logincode', {codeVerifier: 'verifier', state: 'state'});
            expect(result.error).toBe(exchangeError);
            expect(result.failed).toBe(true);
            expect(mockClient.setClientCredentials).not.toHaveBeenCalled();
            expect(mockClient.getMe).not.toHaveBeenCalled();
        });

        it('findSession - handle not found database', async () => {
            const result = await findSession('foo', []);
            expect(result).toBeUndefined();
        });

        it('findSession - by id', async () => {
            await operator.handleSystem({
                systems: [{
                    id: SYSTEM_IDENTIFIERS.SESSION_EXPIRATION,
                    value: {
                        id: 'sessionid1',
                        notificationId: 'notificationid',
                        expiresAt: 123,
                    },
                }],
                prepareRecordsOnly: false,
            });

            const session = await findSession(serverUrl, [session1]);
            expect(session).toBeDefined();
        });

        it('findSession - by device', async () => {
            await DatabaseManager.appDatabase?.operator.handleGlobal({
                globals: [{id: GLOBAL_IDENTIFIERS.DEVICE_TOKEN, value: 'deviceid'}],
                prepareRecordsOnly: false,
            });

            const session = await findSession(serverUrl, [session1]);
            expect(session).toBeDefined();
        });

        it('findSession - non-match device token', async () => {
            await DatabaseManager.appDatabase?.operator.handleGlobal({
                globals: [{id: GLOBAL_IDENTIFIERS.DEVICE_TOKEN, value: 'diffdeviceid'}],
                prepareRecordsOnly: false,
            });

            const session = await findSession(serverUrl, [session1]);
            expect(session).toBeDefined();
        });

        it('findSession - by csrf', async () => {
            const session = await findSession(serverUrl, [session1]);
            expect(session).toBeDefined();
        });

        it('findSession - no csrf token', async () => {
            mockGetCSRFFromCookie.mockResolvedValueOnce('');
            const session = await findSession(serverUrl, [session1]);
            expect(session).toBeUndefined();
        });

        it('findSession - by os', async () => {
            const session = await findSession(serverUrl, [{...session1, props: {os: Platform.OS, csrf: 'diffcsrfid'}}]);
            expect(session).toBeDefined();
        });

        it('findSession - handle error', async () => {
            jest.spyOn(DatabaseManager, 'getServerDatabaseAndOperator').mockImplementationOnce(throwFunc);
            const result = await findSession(serverUrl, []);
            expect(result).toBeUndefined();
        });
    });

    describe('logout', () => {
        const mockEmit = jest.spyOn(DeviceEventEmitter, 'emit').mockImplementation(() => true);
        const mockAlert = jest.spyOn(Alert, 'alert').mockImplementation(() => true);

    type TestCase = {
        options: {
            skipServerLogout: boolean;
            logoutOnAlert: boolean;
            removeServer: boolean;
            skipEvents: boolean;
        };
        withIntl: boolean;
        clientReturnError: boolean;
    }

    const testCases: TestCase[] = [];
    for (const skipServerLogout of [false, true]) {
        for (const logoutOnAlert of [false, true]) {
            for (const removeServer of [false, true]) {
                for (const skipEvents of [false, true]) {
                    for (const withIntl of [false, true]) {
                        for (const clientReturnError of [false, true]) {
                            testCases.push({options: {
                                skipServerLogout,
                                logoutOnAlert,
                                removeServer,
                                skipEvents},
                            withIntl,
                            clientReturnError});
                        }
                    }
                }
            }
        }
    }

    test.each(testCases)('%j', async ({clientReturnError, options, withIntl}) => {
        if (clientReturnError) {
            mockClient.logout.mockImplementationOnce(() => {
                throw new Error('logout error');
            });
        } else {
            mockClient.logout = jest.fn(() => ({status: 'OK'}));
        }

        const mockFormatMessage = jest.spyOn(intl, 'formatMessage');

        const shouldCallClient = !options.skipServerLogout;
        const shouldLogWarning = shouldCallClient && clientReturnError;
        const shouldShowAlert = shouldCallClient && clientReturnError;
        const shouldEmit = !options.skipEvents;
        const shouldEmitBeforeAlert = shouldEmit && (!shouldShowAlert || options.logoutOnAlert);
        const shouldEmitAfterAlert = shouldEmit && !shouldEmitBeforeAlert;
        const expectedResult = !(shouldShowAlert && !options.logoutOnAlert);
        const shouldCloseWebsocket = options.skipServerLogout || !clientReturnError || options.logoutOnAlert;

        const clientCalls = shouldCallClient ? 1 : 0;
        const alertButtons = options.logoutOnAlert ? 1 : 2;

        const result = await logout(serverUrl, withIntl ? intl : undefined, {...options});

        expect(result.data).toBe(expectedResult);
        expect(mockClient.logout).toHaveBeenCalledTimes(clientCalls);
        if (shouldLogWarning) {
            expect(logWarning).toHaveBeenCalled();
        }

        if (shouldEmitBeforeAlert) {
            expect(mockEmit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl, removeServer: options.removeServer});
        } else {
            expect(mockEmit).not.toHaveBeenCalled();
        }

        if (shouldCloseWebsocket) {
            expect(mockWebsocketClient.close).toHaveBeenCalledWith(true);
        } else {
            expect(mockWebsocketClient.close).not.toHaveBeenCalled();
        }

        if (shouldShowAlert) {
            if (withIntl) {
                expect(mockFormatMessage).toHaveBeenCalled();
            }
            expect(mockAlert).toHaveBeenCalled();
            expect(mockAlert.mock.calls[0][2]).toHaveLength(alertButtons);
            if (alertButtons === 2) {
                mockAlert.mock.calls[0][2]?.[0].onPress?.();
                expect(mockClient.logout).toHaveBeenCalledTimes(clientCalls);
                expect(mockEmit).toHaveBeenCalledTimes(0);
            }

            mockAlert.mock.calls[0][2]?.[alertButtons - 1].onPress?.(); // Last button should be confirm
            expect(mockClient.logout).toHaveBeenCalledTimes(clientCalls);
            if (shouldEmitAfterAlert) {
                expect(mockEmit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl, removeServer: options.removeServer});
            } else {
                expect(mockEmit).toHaveBeenCalledTimes(shouldEmitBeforeAlert ? 1 : 0);
            }
        } else {
            expect(mockFormatMessage).not.toHaveBeenCalled();
            expect(mockAlert).not.toHaveBeenCalled();
        }
    });
    });

    describe('mobileQrLogin', () => {
        const qrServerUrl = 'qr.example.com';
        const resolvedServerUrl = 'https://qr.example.com';
        const qrToken = 'a'.repeat(64);
        const credentialsMod = require('@init/credentials');
        const pushProviderMod = require('@init/push_provider');
        let createClientSpy: jest.SpyInstance;
        let invalidateClientSpy: jest.SpyInstance;
        let destroyDbSpy: jest.SpyInstance;
        let setCredsSpy: jest.SpyInstance;
        let removeCredsSpy: jest.SpyInstance;
        let getCredsSpy: jest.SpyInstance;

        beforeEach(async () => {
            jest.clearAllMocks();
            delete (mockClient as {requestHeaders?: Record<string, string>}).requestHeaders;
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({url: resolvedServerUrl});
            jest.mocked(doPing).mockResolvedValue({});
            jest.mocked(getDeviceToken).mockResolvedValue('apple_rn-v2:standard-token');
            createClientSpy = jest.spyOn(NetworkManager, 'createClient').mockResolvedValue(mockClient as never);
            invalidateClientSpy = jest.spyOn(NetworkManager, 'invalidateClient').mockImplementation(() => undefined);
            destroyDbSpy = jest.spyOn(DatabaseManager, 'destroyServerDatabase');
            setCredsSpy = jest.spyOn(credentialsMod, 'setServerCredentials').mockResolvedValue(undefined);
            removeCredsSpy = jest.spyOn(credentialsMod, 'removeServerCredentials').mockResolvedValue(true);
            getCredsSpy = jest.spyOn(credentialsMod, 'getServerCredentials').mockResolvedValue(null);
            mockClient.getClientConfigOld.mockReturnValue({SiteName: 'QR Server', DiagnosticId: 'qr-diagnostic-id'});
            mockClient.loginByMobileQrToken.mockReset().mockResolvedValue({token: 'session-token', csrf: 'csrf-token'});
            mockClient.logout.mockReset().mockResolvedValue({status: 'OK'});
            mockClient.getMe.mockReturnValue(user1);
        });

        afterEach(async () => {
            delete (mockClient as {requestHeaders?: Record<string, string>}).requestHeaders;
            createClientSpy?.mockRestore();
            invalidateClientSpy?.mockRestore();
            destroyDbSpy?.mockRestore();
            setCredsSpy?.mockRestore();
            removeCredsSpy?.mockRestore();
            getCredsSpy?.mockRestore();
            await DatabaseManager.destroyServerDatabase(resolvedServerUrl);
        });

        it('should redeem the code, persist credentials and complete the login', async () => {
            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result.failed).toBe(false);
            expect(result.error).toBeUndefined();
            expect(result.redeemAttempted).toBe(true);
            expect(NetworkManager.createClient).toHaveBeenCalledWith(resolvedServerUrl, undefined);
            expect(mockClient.loginByMobileQrToken).toHaveBeenCalledWith(qrToken, 'apple_rn-v2:standard-token', 'apple_rn-v2:voip-token');
            expect(mockClient.setClientCredentials).toHaveBeenCalledWith('session-token', undefined);
            expect(setCredsSpy).toHaveBeenCalledWith(resolvedServerUrl, 'session-token');
            expect(removeCredsSpy).not.toHaveBeenCalled();
            expect(mockClient.logout).not.toHaveBeenCalled();
            expect(invalidateClientSpy).not.toHaveBeenCalled();
            expect(destroyDbSpy).not.toHaveBeenCalled();
            expect(mockClient.setCSRFToken).toHaveBeenCalledWith('csrf-token');

            const serverDatabase = DatabaseManager.serverDatabases[resolvedServerUrl];
            expect(serverDatabase).toBeDefined();
            const currentUserId = await serverDatabase!.database.get<SystemModel>('System').find(SYSTEM_IDENTIFIERS.CURRENT_USER_ID);
            expect(currentUserId.value).toBe(user1.id);
        });

        it('should await setServerCredentials before settling', async () => {
            let resolveCreds: () => void = () => undefined;
            setCredsSpy.mockImplementationOnce(() => new Promise<void>((resolve) => {
                resolveCreds = resolve;
            }));

            let settled = false;
            const loginPromise = mobileQrLogin(qrServerUrl, qrToken).then((res) => {
                settled = true;
                return res;
            });

            await new Promise(process.nextTick);
            await new Promise(process.nextTick);

            expect(setCredsSpy).toHaveBeenCalledWith(resolvedServerUrl, 'session-token');
            expect(settled).toBe(false);
            expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeUndefined();

            resolveCreds();
            const result = await loginPromise;

            expect(settled).toBe(true);
            expect(result.failed).toBe(false);
            expect(result.redeemAttempted).toBe(true);
        });

        it('should omit rustore_rn-v2 from pre-auth loginByMobileQrToken and call syncSessionPropsForServer after completeSSOLogin', async () => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('rustore_rn-v2:vendor-qr-token');
            const syncSpy = jest.spyOn(pushProviderMod, 'syncSessionPropsForServer').mockImplementationOnce(async () => {
                expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeDefined();
                return {};
            });

            try {
                const result = await mobileQrLogin(qrServerUrl, qrToken);

                expect(result.failed).toBe(false);
                expect(result.redeemAttempted).toBe(true);
                expect(mockClient.loginByMobileQrToken).toHaveBeenCalledWith(qrToken, '', 'apple_rn-v2:voip-token');
                expect(syncSpy).toHaveBeenCalledWith(resolvedServerUrl, {force: false});
            } finally {
                syncSpy.mockRestore();
            }
        });

        it('should re-check DatabaseManager.searchUrl after resolveServerUrl and abort without createClient if already signed in', async () => {
            const searchSpy = jest.spyOn(DatabaseManager, 'searchUrl').mockReturnValueOnce(resolvedServerUrl);

            try {
                const result = await mobileQrLogin(qrServerUrl, qrToken);

                expect(result).toEqual({alreadySignedIn: resolvedServerUrl, failed: false, redeemAttempted: false});
                expect(searchSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
                expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
                expect(mockClient.logout).not.toHaveBeenCalled();
                expect(invalidateClientSpy).not.toHaveBeenCalled();
                expect(destroyDbSpy).not.toHaveBeenCalled();
            } finally {
                searchSpy.mockRestore();
            }
        });

        it('should not fall back to http when https cannot be resolved', async () => {
            const error = new Error('no https');
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({error});

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith(qrServerUrl, false);
            expect(NetworkManager.createClient).not.toHaveBeenCalled();
            expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
            expect(result).toEqual({error, failed: true, redeemAttempted: false});
        });

        it('should reject when https resolution redirects to http without sending the QR token', async () => {
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'http://qr.example.com'});

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith(qrServerUrl, false);
            expect(NetworkManager.createClient).not.toHaveBeenCalled();
            expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
            expect(result.failed).toBe(true);
            expect(result.redeemAttempted).toBe(false);
            expect(result.error).toBeInstanceOf(Error);
        });

        it('should return the error with redeemAttempted false when the server cannot be reached', async () => {
            const error = new Error('unreachable');
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({error});

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result).toEqual({error, failed: true, redeemAttempted: false});
            expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
            expect(removeCredsSpy).not.toHaveBeenCalled();
            expect(mockClient.logout).not.toHaveBeenCalled();
            expect(invalidateClientSpy).not.toHaveBeenCalled();
            expect(destroyDbSpy).not.toHaveBeenCalled();
        });

        it('should return failed true and redeemAttempted false when getClientConfigOld fails before loginByMobileQrToken', async () => {
            const error = new Error('config fetch failed');
            mockClient.getClientConfigOld.mockImplementationOnce(() => Promise.reject(error));

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result).toEqual({error, failed: true, redeemAttempted: false});
            expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
            expect(setCredsSpy).not.toHaveBeenCalled();
            expect(removeCredsSpy).not.toHaveBeenCalled();
            expect(mockClient.logout).not.toHaveBeenCalled();
            expect(invalidateClientSpy).not.toHaveBeenCalled();
            expect(destroyDbSpy).not.toHaveBeenCalled();
            expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeUndefined();
        });

        it('should return the client error with redeemAttempted true when loginByMobileQrToken fails', async () => {
            const error = {status_code: 401, server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error'};
            mockClient.loginByMobileQrToken.mockRejectedValueOnce(error);

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result).toEqual({error, failed: true, redeemAttempted: true});
            expect(mockClient.setClientCredentials).not.toHaveBeenCalled();
            expect(setCredsSpy).not.toHaveBeenCalled();
            expect(removeCredsSpy).not.toHaveBeenCalled();
            expect(mockClient.logout).not.toHaveBeenCalled();
            expect(invalidateClientSpy).not.toHaveBeenCalled();
            expect(destroyDbSpy).not.toHaveBeenCalled();
            expect(mockClient.setCSRFToken).not.toHaveBeenCalled();
            expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeUndefined();
        });

        it('should roll back client auth and Keychain credentials when loginByMobileQrToken rejects after the Token header interceptor installed credentials', async () => {
            const error = new Error('Invalid mobile QR login response');
            mockClient.loginByMobileQrToken.mockImplementationOnce(async () => {
                (mockClient as {requestHeaders?: Record<string, string>}).requestHeaders = {
                    [HEADER_AUTH]: 'BEARER intercepted-token',
                };
                getCredsSpy.mockResolvedValueOnce({
                    serverUrl: resolvedServerUrl,
                    userId: 'intercepted-token',
                    token: 'intercepted-token',
                });
                throw error;
            });

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result).toEqual({error, failed: true, redeemAttempted: true});
            expect(mockClient.logout).toHaveBeenCalledTimes(1);
            expect(invalidateClientSpy).toHaveBeenCalledWith(resolvedServerUrl);
            expect(removeCredsSpy).toHaveBeenCalledWith(resolvedServerUrl);
            expect(destroyDbSpy).not.toHaveBeenCalled();
        });

        it('should serialize concurrent alias URLs that resolve to the same server and never remove the winning attempt credentials', async () => {
            let resolveFirstRedeem!: (value: {token: string; csrf: string}) => void;
            let markFirstRedeemStarted!: () => void;
            const firstRedeemStarted = new Promise<void>((resolve) => {
                markFirstRedeemStarted = resolve;
            });
            mockClient.loginByMobileQrToken.mockImplementationOnce(() => {
                markFirstRedeemStarted();
                return new Promise((resolve) => {
                    resolveFirstRedeem = resolve;
                });
            });

            const firstAttempt = mobileQrLogin('alias-a.example.com', 'token-a');
            const secondAttempt = mobileQrLogin('alias-b.example.com', 'token-b');

            await firstRedeemStarted;

            resolveFirstRedeem({token: 'session-token', csrf: 'csrf-token'});
            const [firstResult, secondResult] = await Promise.all([firstAttempt, secondAttempt]);

            expect(firstResult).toEqual({error: undefined, failed: false, redeemAttempted: true});
            expect(secondResult).toEqual({alreadySignedIn: resolvedServerUrl, failed: false, redeemAttempted: false});
            expect(mockClient.loginByMobileQrToken).toHaveBeenCalledTimes(1);
            expect(removeCredsSpy).not.toHaveBeenCalled();
            expect(invalidateClientSpy).not.toHaveBeenCalled();
        });

        it('should revoke session, invalidate client and remove persisted credentials when getMe fails after redeeming the token', async () => {
            const error = new Error('getMe failed');
            const cleanupOrder: string[] = [];
            mockClient.logout.mockImplementationOnce(async () => {
                cleanupOrder.push('logout');
                return {status: 'OK'};
            });
            invalidateClientSpy.mockImplementationOnce(() => {
                cleanupOrder.push('invalidateClient');
            });
            mockClient.getMe.mockImplementationOnce(() => Promise.reject(error) as never);

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result).toEqual({error, failed: true, redeemAttempted: true});
            expect(setCredsSpy).toHaveBeenCalledWith(resolvedServerUrl, 'session-token');
            expect(mockClient.logout).toHaveBeenCalledTimes(1);
            expect(invalidateClientSpy).toHaveBeenCalledWith(resolvedServerUrl);
            expect(cleanupOrder).toEqual(['logout', 'invalidateClient']);
            expect(removeCredsSpy).toHaveBeenCalledWith(resolvedServerUrl);
            expect(destroyDbSpy).not.toHaveBeenCalled();
            expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeUndefined();
        });

        it('should revoke session, invalidate client and remove persisted credentials when doPing throws after redeeming the token', async () => {
            const error = new Error('doPing failed');
            jest.mocked(doPing).mockRejectedValueOnce(error);

            const result = await mobileQrLogin(qrServerUrl, qrToken);

            expect(result).toEqual({error, failed: true, redeemAttempted: true});
            expect(mockClient.logout).toHaveBeenCalledTimes(1);
            expect(invalidateClientSpy).toHaveBeenCalledWith(resolvedServerUrl);
            expect(removeCredsSpy).toHaveBeenCalledWith(resolvedServerUrl);
            expect(destroyDbSpy).not.toHaveBeenCalled();
        });

        it('should roll back client, credentials and database when completeSSOLogin fails during database creation', async () => {
            const dbError = new Error('createServerDatabase failed');
            const createDbSpy = jest.spyOn(DatabaseManager, 'createServerDatabase').mockRejectedValueOnce(dbError);

            try {
                const result = await mobileQrLogin(qrServerUrl, qrToken);

                expect(result).toEqual({error: dbError, failed: true, redeemAttempted: true});
                expect(setCredsSpy).toHaveBeenCalledWith(resolvedServerUrl, 'session-token');
                expect(mockClient.logout).toHaveBeenCalledTimes(1);
                expect(invalidateClientSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(removeCredsSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(destroyDbSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeUndefined();
            } finally {
                createDbSpy.mockRestore();
            }
        });

        it('should destroy the newly created server database and clean up credentials/client when handleUsers fails inside completeSSOLogin', async () => {
            const handleUsersError = new Error('handleUsers failed');
            const realCreateDb = DatabaseManager.createServerDatabase.bind(DatabaseManager);
            const createDbSpy = jest.spyOn(DatabaseManager, 'createServerDatabase').mockImplementationOnce(async (args) => {
                const created = await realCreateDb(args);
                if (created) {
                    jest.spyOn(created.operator, 'handleUsers').mockRejectedValueOnce(handleUsersError);
                }
                return created;
            });

            try {
                const result = await mobileQrLogin(qrServerUrl, qrToken);

                expect(result).toEqual({error: handleUsersError, failed: true, redeemAttempted: true});
                expect(mockClient.logout).toHaveBeenCalledTimes(1);
                expect(invalidateClientSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(removeCredsSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(destroyDbSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(DatabaseManager.serverDatabases[resolvedServerUrl]).toBeUndefined();
                expect(DatabaseManager.searchUrl(resolvedServerUrl)).toBeUndefined();
            } finally {
                createDbSpy.mockRestore();
            }
        });

        it('should fail and roll back client, credentials and database when createServerDatabase resolves to undefined', async () => {
            const createDbSpy = jest.spyOn(DatabaseManager, 'createServerDatabase').mockResolvedValueOnce(undefined);

            try {
                const result = await mobileQrLogin(qrServerUrl, qrToken);

                expect(result).toEqual({error: 'Failed to create server database', failed: true, redeemAttempted: true});
                expect(mockClient.logout).toHaveBeenCalledTimes(1);
                expect(invalidateClientSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(removeCredsSpy).toHaveBeenCalledWith(resolvedServerUrl);
                expect(destroyDbSpy).toHaveBeenCalledWith(resolvedServerUrl);
            } finally {
                createDbSpy.mockRestore();
            }
        });
        it('should deny mobileQrLogin without contacting the server when EMM restricts to another server', async () => {
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
                allowOtherServers: 'false',
                serverUrl: 'https://allowed.example.com',
            } as ManagedConfig);

            try {
                const result = await mobileQrLogin(qrServerUrl, qrToken);

                expect(result).toEqual({emmDenied: true, failed: true, redeemAttempted: false});
                expect(getServerUrlAfterRedirect).not.toHaveBeenCalled();
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
                expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });

        it('should deny mobileQrLogin when an EMM-allowed server redirects to a different host', async () => {
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
                allowOtherServers: 'false',
                serverUrl: 'https://allowed.example.com',
            } as ManagedConfig);
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'https://other.example.com'});

            try {
                const result = await mobileQrLogin('allowed.example.com', qrToken);

                expect(result).toEqual({emmDenied: true, failed: true, redeemAttempted: false});
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
                expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });
    });

    describe('magicLinkLogin EMM enforcement', () => {
        const magicToken = 'm'.repeat(64);
        let createClientSpy: jest.SpyInstance;

        beforeEach(() => {
            jest.clearAllMocks();
            createClientSpy = jest.spyOn(NetworkManager, 'createClient').mockResolvedValue(mockClient as never);
        });

        afterEach(() => {
            createClientSpy?.mockRestore();
        });

        it('should reject an HTTPS-to-HTTP redirect downgrade under a managed HTTPS policy before creating a client', async () => {
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
                allowOtherServers: 'false',
                serverUrl: 'https://allowed.example.com',
            } as ManagedConfig);
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'http://allowed.example.com'});

            try {
                const result = await magicLinkLogin('allowed.example.com', magicToken);

                expect(result.failed).toBe(true);
                expect(result.error).toBeInstanceOf(Error);
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
                expect(mockClient.loginByMagicLinkLogin).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });

        it('should not fall back to HTTP on TLS error under a managed HTTPS policy', async () => {
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
                allowOtherServers: 'false',
                serverUrl: 'https://allowed.example.com',
            } as ManagedConfig);
            const tlsError = new Error('TLS failure');
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({error: tlsError});

            try {
                const result = await magicLinkLogin('allowed.example.com', magicToken);

                expect(result).toEqual({error: tlsError, failed: true});
                expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });

        it('should re-read live EMM config after resolveServerUrl and reject magicLinkLogin if policy tightened mid-request', async () => {
            let currentManagedConfig: ManagedConfig = {};
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockImplementation(() => currentManagedConfig);
            jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(async () => {
                currentManagedConfig = {
                    allowOtherServers: 'false',
                    serverUrl: 'https://allowed.example.com',
                };
                return {url: 'https://other.example.com'};
            });

            try {
                const result = await magicLinkLogin('other.example.com', magicToken);

                expect(result.failed).toBe(true);
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
                expect(mockClient.loginByMagicLinkLogin).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });

        it('should re-read live EMM config after resolveMobileQrServerUrl and reject preview/login if policy tightened mid-request', async () => {
            let currentManagedConfig: ManagedConfig = {};
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockImplementation(() => currentManagedConfig);
            jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(async () => {
                currentManagedConfig = {
                    allowOtherServers: 'false',
                    serverUrl: 'https://allowed.example.com',
                };
                return {url: 'https://other.example.com'};
            });

            try {
                const previewResult = await getMobileQrLoginPreview('other.example.com', magicToken);
                expect(previewResult).toEqual({emmDenied: true});

                currentManagedConfig = {};
                jest.mocked(getServerUrlAfterRedirect).mockImplementationOnce(async () => {
                    currentManagedConfig = {
                        allowOtherServers: 'false',
                        serverUrl: 'https://allowed.example.com',
                    };
                    return {url: 'https://other.example.com'};
                });

                const loginResult = await mobileQrLogin('other.example.com', magicToken);
                expect(loginResult).toEqual({emmDenied: true, failed: true, redeemAttempted: false});
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });
    });

    describe('getMobileQrLoginPreview', () => {
        const qrServerUrl = 'qr.example.com';
        const resolvedServerUrl = 'https://qr.example.com';
        const qrToken = 'a'.repeat(64);
        const preview = {username: 'alice', display_name: 'Alice Smith', site_name: 'Bettermost'};
        let createClientSpy: jest.SpyInstance;

        beforeEach(() => {
            jest.clearAllMocks();
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValue({url: resolvedServerUrl});
            createClientSpy = jest.spyOn(NetworkManager, 'createClient').mockResolvedValue(mockClient as never);
            mockClient.getMobileQrLoginPreview.mockReset().mockResolvedValue(preview);
        });

        afterEach(() => {
            createClientSpy?.mockRestore();
        });

        it('should fetch the preview from the resolved server without signing in', async () => {
            const result = await getMobileQrLoginPreview(qrServerUrl, qrToken);

            expect(result).toEqual({preview, serverUrl: resolvedServerUrl});
            expect(NetworkManager.createClient).toHaveBeenCalledWith(resolvedServerUrl, undefined);
            expect(mockClient.getMobileQrLoginPreview).toHaveBeenCalledWith(qrToken);
            expect(mockClient.loginByMobileQrToken).not.toHaveBeenCalled();
        });

        it('should not replace the client of a loaded server', async () => {
            jest.spyOn(DatabaseManager, 'searchUrl').mockReturnValueOnce(resolvedServerUrl);

            const result = await getMobileQrLoginPreview(qrServerUrl, qrToken);

            expect(result).toEqual({alreadySignedIn: resolvedServerUrl});
            expect(NetworkManager.createClient).not.toHaveBeenCalled();
            expect(mockClient.getMobileQrLoginPreview).not.toHaveBeenCalled();
        });

        it('should return the error without retrying http when https cannot be resolved', async () => {
            const error = new Error('unreachable');
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({error});

            const result = await getMobileQrLoginPreview(qrServerUrl, qrToken);

            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith(qrServerUrl, false);
            expect(NetworkManager.createClient).not.toHaveBeenCalled();
            expect(result).toEqual({error});
            expect(mockClient.getMobileQrLoginPreview).not.toHaveBeenCalled();
        });

        it('should reject when https resolution redirects to http without sending the preview token', async () => {
            jest.mocked(getServerUrlAfterRedirect).mockResolvedValueOnce({url: 'http://qr.example.com'});

            const result = await getMobileQrLoginPreview(qrServerUrl, qrToken);

            expect(getServerUrlAfterRedirect).toHaveBeenCalledTimes(1);
            expect(getServerUrlAfterRedirect).toHaveBeenCalledWith(qrServerUrl, false);
            expect(NetworkManager.createClient).not.toHaveBeenCalled();
            expect(mockClient.getMobileQrLoginPreview).not.toHaveBeenCalled();
            expect('error' in result && result.error).toBeInstanceOf(Error);
        });

        it('should deny preview without contacting the server when EMM restricts to another server', async () => {
            const emmSpy = jest.spyOn(Emm, 'getManagedConfig').mockReturnValue({
                allowOtherServers: 'false',
                serverUrl: 'https://allowed.example.com',
            } as ManagedConfig);

            try {
                const result = await getMobileQrLoginPreview(qrServerUrl, qrToken);

                expect(result).toEqual({emmDenied: true});
                expect(getServerUrlAfterRedirect).not.toHaveBeenCalled();
                expect(NetworkManager.createClient).not.toHaveBeenCalled();
                expect(mockClient.getMobileQrLoginPreview).not.toHaveBeenCalled();
            } finally {
                emmSpy.mockRestore();
            }
        });

        it('should return the client error so the status code can be inspected', async () => {
            const error = {status_code: 401, server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error'};
            mockClient.getMobileQrLoginPreview.mockRejectedValueOnce(error);

            const result = await getMobileQrLoginPreview(qrServerUrl, qrToken);

            expect(result).toEqual({error});
        });
    });

    describe('nativeEntraLogin', () => {
        const serverDisplayName = 'Test Server';
        const serverIdentifier = 'test-server-id';
        const intuneScope = 'api://test-scope/.default';

        const mockTokens = {
            accessToken: 'mock-access-token',
            idToken: 'mock-id-token',
            identity: {
                upn: 'test@example.com',
                tid: 'tenant-id',
                oid: 'object-id',
            },
        };

        let IntuneManager: any;

        beforeEach(() => {
        // Get the mocked IntuneManager
            IntuneManager = require('@managers/intune_manager').default;

            // Reset all mocks
            jest.clearAllMocks();

            // Set up default implementations
            IntuneManager.login.mockResolvedValue(mockTokens);
            IntuneManager.enrollServer.mockReturnValue(undefined);
            IntuneManager.isManagedServer.mockReturnValue(false);

            mockClient.loginByIntune.mockReset().mockImplementation(() => Promise.resolve(user1));
            mockGetCSRFFromCookie.mockImplementation(() => Promise.resolve('csrfid'));
        });

        it('should successfully login on first try without enrollment', async () => {
            IntuneManager.isManagedServer.mockReturnValue(false);
            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(false);
            expect(IntuneManager.login).toHaveBeenCalledWith(serverUrl, [intuneScope]);
            expect(mockClient.loginByIntune).toHaveBeenCalledWith(
                mockTokens.accessToken,
                'apple_rn-v2:standard-token',
                'apple_rn-v2:voip-token',
            );
            expect(mockClient.setCSRFToken).toHaveBeenCalledWith('csrfid');
            expect(IntuneManager.enrollServer).toHaveBeenCalledWith(serverUrl, mockTokens.identity);
        });

        it('should handle 401 token expiration and retry with refreshed token', async () => {
            const refreshedTokens = {
                ...mockTokens,
                accessToken: 'refreshed-access-token',
            };

            mockClient.loginByIntune.mockRejectedValueOnce({status_code: 401} as never).mockResolvedValueOnce(user1);
            IntuneManager.login.mockResolvedValueOnce(mockTokens).mockResolvedValueOnce(refreshedTokens);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(false);
            expect(IntuneManager.login).toHaveBeenCalledTimes(2);
            expect(mockClient.loginByIntune).toHaveBeenCalledTimes(2);
            expect(mockClient.loginByIntune).toHaveBeenNthCalledWith(
                2,
                refreshedTokens.accessToken,
                'apple_rn-v2:standard-token',
                'apple_rn-v2:voip-token',
            );
        });

        it('should handle 412 MAM enrollment required', async () => {
            const error = {status_code: 412};
            mockClient.loginByIntune.mockRejectedValueOnce(error);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(true);
            expect(result.error).toEqual(error);
        });

        it('should handle 400 LDAP user missing error', async () => {
            const error = {
                status_code: 400,
                server_error_id: 'ent.intune.login.ldap_user_missing.app_error',
            };
            mockClient.loginByIntune.mockRejectedValueOnce(error);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(true);
            expect(result.error).toEqual(error);
        });

        it('should handle 409 user deactivated error', async () => {
            const error = {status_code: 409};
            mockClient.loginByIntune.mockRejectedValueOnce(error);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(true);
            expect(result.error).toEqual(error);
        });

        it('should handle 428 account creation blocked error', async () => {
            const error = {
                status_code: 428,
                server_error_id: 'ent.intune.login.account_creation_blocked.app_error',
            };
            mockClient.loginByIntune.mockRejectedValueOnce(error);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(true);
            expect(result.error).toEqual(error);
        });

        it('should handle MSAL login failure', async () => {
            const msalError = {
                domain: 'MSALErrorDomain',
                code: -50005,
                message: 'User canceled authentication',
            };
            IntuneManager.login.mockRejectedValueOnce(msalError);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(true);
            expect(result.error).toEqual(msalError);
        });

        it('should enroll in MAM after successful login if not already managed', async () => {
            IntuneManager.isManagedServer.mockReturnValue(false);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(false);
            expect(IntuneManager.isManagedServer).toHaveBeenCalledWith(serverUrl);
            expect(IntuneManager.enrollServer).toHaveBeenCalledWith(serverUrl, mockTokens.identity);
        });

        it('should skip MAM enrollment if already managed', async () => {
            IntuneManager.isManagedServer.mockReturnValue(true);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(false);
            expect(IntuneManager.isManagedServer).toHaveBeenCalledWith(serverUrl);
            expect(IntuneManager.enrollServer).not.toHaveBeenCalled();
        });

        it('should handle generic server errors', async () => {
            const error = {status_code: 500, message: 'Internal server error'};
            mockClient.loginByIntune.mockRejectedValueOnce(error);

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(true);
            expect(result.error).toEqual(error);
        });

        it('should omit rustore_rn-v2 from pre-auth Intune login and attach post-login', async () => {
            jest.mocked(getDeviceToken).mockResolvedValue('rustore_rn-v2:vendor-intune-tok');
            mockClient.setExtraSessionProps.mockResolvedValueOnce({});

            const result = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);

            expect(result.failed).toBe(false);
            expect(mockClient.loginByIntune).toHaveBeenCalledWith(
                mockTokens.accessToken,
                '',
                'apple_rn-v2:voip-token',
            );
            expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                'rustore_rn-v2:vendor-intune-tok',
                expect.any(Boolean),
                expect.anything(),
                'apple_rn-v2:voip-token',
                undefined,
            );
            jest.mocked(getDeviceToken).mockResolvedValue('apple_rn-v2:standard-token');
        });

        it('should omit huawei_rn device token on pre-auth login so older servers do not reject sign-in with HTTP 400', async () => {
            const {getDeviceToken: getGlobalDeviceToken} = require('@queries/app/global');
            jest.mocked(getGlobalDeviceToken).mockResolvedValueOnce('huawei_rn-v2:hms-token-123');

            const intuneResult = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);
            expect(intuneResult.failed).toBe(false);
            expect(mockClient.loginByIntune).toHaveBeenCalledWith(
                mockTokens.accessToken,
                '',
                'apple_rn-v2:voip-token',
            );

            // Password / LDAP login against an older server that rejects huawei_rn in DoLogin.
            jest.mocked(getGlobalDeviceToken).mockResolvedValueOnce('huawei_rn-v2:hms-token-123');
            (mockClient.login as jest.Mock).mockImplementationOnce((_loginId: string, _password: string, _mfa: string, deviceId: string) => {
                if (deviceId.startsWith('huawei_rn')) {
                    const err = Object.assign(new Error('invalid device id'), {
                        status_code: 400,
                        server_error_id: 'api.user.attach_device_id.invalid_device_id.app_error',
                    });
                    return Promise.reject(err);
                }
                return Promise.resolve(user1);
            });
            const loginResult = await login(serverUrl, {
                loginId: 'user1',
                password: 'password',
                config: {DiagnosticId: 'diag-1'} as ClientConfig,
                license: {},
                serverDisplayName,
            });
            expect(loginResult.failed).toBe(false);
            expect(mockClient.login).toHaveBeenCalledWith(
                'user1',
                'password',
                undefined,
                '',
                'apple_rn-v2:voip-token',
                false,
            );
        });

        it('should coalesce post-login vendor PUT with loginEntry first-connect so only one PUT is sent', async () => {
            const credentialsMod = require('@init/credentials');
            const {setExtraSessionProps} = require('./entry/common');
            const {getDeviceToken: getGlobalDeviceToken} = require('@queries/app/global');
            jest.mocked(getGlobalDeviceToken).mockResolvedValue('rustore_rn-v2:vendor-single-put');
            mockClient.setExtraSessionProps.mockClear();
            mockClient.setExtraSessionProps.mockResolvedValue({});

            const credsSpy = jest.spyOn(credentialsMod, 'getServerCredentials').mockResolvedValue({
                serverUrl,
                userId: user1.id,
                token: 'session-token',
            });
            const createWsSpy = jest.spyOn(WebsocketManager, 'createClient').mockResolvedValue(undefined as any);

            // Simulate production loginEntry -> WebsocketManager.initializeClient -> handleFirstConnect -> setExtraSessionProps.
            const initSpy = jest.spyOn(WebsocketManager, 'initializeClient').mockImplementation(async (url: string, label?: RequestGroupLabel) => {
                setExtraSessionProps(url, label);
            });

            try {
                const loginResult = await login(serverUrl, {
                    loginId: 'user1',
                    password: 'password',
                    config: {DiagnosticId: 'diag-1'} as ClientConfig,
                    license: {},
                    serverDisplayName,
                });
                expect(loginResult.failed).toBe(false);
                expect(initSpy).toHaveBeenCalledTimes(1);
                expect(mockClient.setExtraSessionProps).toHaveBeenCalledTimes(1);
                expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                    'rustore_rn-v2:vendor-single-put',
                    expect.any(Boolean),
                    expect.anything(),
                    'apple_rn-v2:voip-token',
                    'Login',
                );

                // Same coalescing guarantee for nativeEntraLogin (Intune) with vendor token.
                mockClient.setExtraSessionProps.mockClear();
                initSpy.mockClear();
                const intuneResult = await nativeEntraLogin(serverUrl, serverDisplayName, serverIdentifier, intuneScope);
                expect(intuneResult.failed).toBe(false);
                expect(initSpy).toHaveBeenCalledTimes(1);
                expect(mockClient.setExtraSessionProps).toHaveBeenCalledTimes(1);
                expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                    'rustore_rn-v2:vendor-single-put',
                    expect.any(Boolean),
                    expect.anything(),
                    'apple_rn-v2:voip-token',
                    'Login',
                );
            } finally {
                credsSpy.mockRestore();
                createWsSpy.mockRestore();
                initSpy.mockRestore();
                jest.mocked(getGlobalDeviceToken).mockResolvedValue('apple_rn-v2:standard-token');
            }
        });
    });
});
