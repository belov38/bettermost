// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm from '@mattermost/react-native-emm';
import {defineMessages, type IntlShape} from 'react-intl';
import {Alert, DeviceEventEmitter, type AlertButton} from 'react-native';

import {cancelSessionNotification, findSession} from '@actions/local/session';
import {doPing} from '@actions/remote/general';
import * as ClientConstants from '@client/rest/constants';
import {Database, Events} from '@constants';
import {SYSTEM_IDENTIFIERS} from '@constants/database';
import {HTTP_UNAUTHORIZED} from '@constants/network';
import DatabaseManager from '@database/manager';
import {
    clearAndroidDeferredPushSync,
    rotateAndroidServerSessionEpoch,
} from '@init/android_push_provider';
import {noteLivePreauthSecretHeader, removeServerCredentials, setServerCredentials} from '@init/credentials';
import {
    getDeviceTokenForLogin,
    resetServerSessionSyncConfirmation,
    syncSessionPropsForServer,
} from '@init/push_provider';
import IntuneManager from '@managers/intune_manager';
import NetworkManager from '@managers/network_manager';
import WebsocketManager from '@managers/websocket_manager';
import {getDeviceToken, getVoIPDeviceToken} from '@queries/app/global';
import {getServerDisplayName} from '@queries/app/servers';
import {getCurrentUserId} from '@queries/servers/system';
import {getCurrentUser} from '@queries/servers/user';
import EphemeralStore from '@store/ephemeral_store';
import {getFullErrorMessage, isErrorWithStatusCode, isErrorWithUrl} from '@utils/errors';
import {getIntlShape} from '@utils/general';
import {logWarning, logError, logDebug} from '@utils/log';
import {scheduleExpiredNotification} from '@utils/notification';
import {canReceiveNotifications} from '@utils/push_proxy';
import {type SAMLChallenge} from '@utils/saml_challenge';
import {getCSRFFromCookie} from '@utils/security';
import {isManagedHttpsServer, isServerBlockedByManagedConfig} from '@utils/server/managed_config';
import {getServerUrlAfterRedirect} from '@utils/url';

import {loginEntry} from './entry';
import {cancelForegroundPushReconciliation} from './entry/common';

import type {Client} from '@client/rest';
import type {LoginArgs} from '@typings/database/database';

const logoutMessages = defineMessages({
    title: {
        id: 'logout.fail.title',
        defaultMessage: 'Logout not complete',
    },
    bodyForced: {
        id: 'logout.fail.message.forced',
        defaultMessage: 'We could not log you out of the server. Some data may continue to be accessible to this device once the device goes back online.',
    },
    body: {
        id: 'logout.fail.message',
        defaultMessage: 'You’re not fully logged out. Some data may continue to be accessible to this device once the device goes back online. What do you want to do?',
    },
    cancel: {
        id: 'logout.fail.cancel',
        defaultMessage: 'Cancel',
    },
    continue: {
        id: 'logout.fail.continue_anyway',
        defaultMessage: 'Continue Anyway',
    },
    ok: {
        id: 'logout.fail.ok',
        defaultMessage: 'OK',
    },
});

export const addPushProxyVerificationStateFromLogin = async (serverUrl: string) => {
    try {
        const {operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);

        const systems: IdValue[] = [];

        // Set push proxy verification
        const ppVerification = EphemeralStore.getPushProxyVerificationState(serverUrl);
        if (ppVerification) {
            systems.push({id: SYSTEM_IDENTIFIERS.PUSH_VERIFICATION_STATUS, value: ppVerification});
        }

        if (systems.length) {
            await operator.handleSystem({systems, prepareRecordsOnly: false});
        }

        return {};
    } catch (error) {
        logDebug('error setting the push proxy verification state on login', error);
        return {error};
    }
};
export const forceLogoutIfNecessary = async (serverUrl: string, err: unknown) => {
    const database = DatabaseManager.serverDatabases[serverUrl]?.database;
    if (!database) {
        return {error: `${serverUrl} database not found`, logout: false};
    }

    const currentUserId = await getCurrentUserId(database);

    if (isErrorWithStatusCode(err) && err.status_code === HTTP_UNAUTHORIZED && isErrorWithUrl(err) && err.url?.indexOf('/login') === -1 && currentUserId) {
        await logout(serverUrl, undefined, {skipServerLogout: true});
        return {error: null, logout: true};
    }

    return {error: null, logout: false};
};

export const fetchSessions = async (serverUrl: string, currentUserId: string) => {
    let client;
    try {
        client = NetworkManager.getClient(serverUrl);
    } catch {
        return undefined;
    }

    try {
        return await client.getSessions(currentUserId);
    } catch (error) {
        logDebug('error on fetchSessions', getFullErrorMessage(error));
        await forceLogoutIfNecessary(serverUrl, error);
    }

    return undefined;
};

export const login = async (serverUrl: string, {ldapOnly = false, loginId, mfaToken, password, config, serverDisplayName}: LoginArgs): Promise<LoginActionResponse> => {
    let deviceToken;
    let user: UserProfile;

    const appDatabase = DatabaseManager.appDatabase?.database;
    if (!appDatabase) {
        return {error: 'App database not found.', failed: true};
    }

    try {
        const client = NetworkManager.getClient(serverUrl);
        deviceToken = await getDeviceToken();
        const loginDeviceToken = getDeviceTokenForLogin(deviceToken);
        const voipDeviceToken = await getVoIPDeviceToken();
        user = await client.login(
            loginId,
            password,
            mfaToken,
            loginDeviceToken,
            voipDeviceToken,
            ldapOnly,
        );

        const server = await DatabaseManager.createServerDatabase({
            config: {
                dbName: serverUrl,
                serverUrl,
                identifier: config.DiagnosticId,
                displayName: serverDisplayName,
            },
        });

        await server?.operator.handleUsers({users: [user], prepareRecordsOnly: false});
        await server?.operator.handleSystem({
            systems: [{
                id: Database.SYSTEM_IDENTIFIERS.CURRENT_USER_ID,
                value: user.id,
            }],
            prepareRecordsOnly: false,
        });
        const csrfToken = await getCSRFFromCookie(serverUrl);
        client.setCSRFToken(csrfToken);
    } catch (error) {
        logDebug('error on login', getFullErrorMessage(error));
        return {error, failed: true};
    }

    try {
        await addPushProxyVerificationStateFromLogin(serverUrl);
        resetServerSessionSyncConfirmation(serverUrl);
        await rotateAndroidServerSessionEpoch(serverUrl).catch(() => undefined);
        await clearAndroidDeferredPushSync(serverUrl).catch(() => undefined);
        const {error} = await loginEntry({serverUrl});
        if (deviceToken && !getDeviceTokenForLogin(deviceToken)) {
            await syncSessionPropsForServer(serverUrl, {force: false});
        }
        await DatabaseManager.setActiveServerDatabase(serverUrl);
        EphemeralStore.clearPendingPreauthSecret(serverUrl);
        return {error, failed: false};
    } catch (error) {
        return {error, failed: false};
    }
};

type LogoutOptions = {
    skipServerLogout?: boolean;
    removeServer?: boolean;
    skipEvents?: boolean;
    logoutOnAlert?: boolean;
    skipAlert?: boolean; // Skip showing alert dialog (for automated wipes)
};

export const logout = async (
    serverUrl: string,
    intl: IntlShape | undefined,
    {
        skipServerLogout = false,
        removeServer = false,
        skipEvents = false,
        logoutOnAlert = false,
        skipAlert = false,
    }: LogoutOptions = {}) => {
    if (!skipServerLogout) {
        let loggedOut = false;
        try {
            const client = NetworkManager.getClient(serverUrl);
            const response = await client.logout();
            if (response.status === 'OK') {
                loggedOut = true;
            }
        } catch (error) {
            // We want to log the user even if logging out from the server failed
            logWarning('An error occurred logging out from the server', serverUrl, getFullErrorMessage(error));
        }

        if (!loggedOut && !skipAlert) {
            const title = intl?.formatMessage(logoutMessages.title) || logoutMessages.title.defaultMessage;

            const bodyMessage = logoutOnAlert ? logoutMessages.bodyForced : logoutMessages.body;
            const confirmMessage = logoutOnAlert ? logoutMessages.ok : logoutMessages.continue;
            const body = intl?.formatMessage(bodyMessage) || bodyMessage.defaultMessage;
            const cancel = intl?.formatMessage(logoutMessages.cancel) || logoutMessages.cancel.defaultMessage;
            const confirm = intl?.formatMessage(confirmMessage) || confirmMessage.defaultMessage;

            const buttons: AlertButton[] = logoutOnAlert ? [] : [{text: cancel, style: 'cancel'}];
            buttons.push({
                text: confirm,
                onPress: logoutOnAlert ? undefined : () => {
                    logout(serverUrl, intl, {skipEvents, removeServer, logoutOnAlert, skipServerLogout: true});
                },
            });
            Alert.alert(
                title,
                body,
                buttons,
            );

            if (!logoutOnAlert) {
                return {data: false};
            }
        }
    }

    cancelForegroundPushReconciliation(serverUrl);
    rotateAndroidServerSessionEpoch(serverUrl).catch(() => undefined);
    WebsocketManager.getClient(serverUrl)?.close(true);
    if (!skipEvents) {
        DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {serverUrl, removeServer});
    }

    return {data: true};
};

export const scheduleSessionNotification = async (serverUrl: string) => {
    try {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const sessions = await fetchSessions(serverUrl, 'me');
        const user = await getCurrentUser(database);
        const serverName = await getServerDisplayName(serverUrl);

        await cancelSessionNotification(serverUrl);

        if (sessions) {
            const session = await findSession(serverUrl, sessions);

            if (session) {
                const sessionId = session.id;
                const notificationId = scheduleExpiredNotification(serverUrl, session, serverName, user?.locale);
                operator.handleSystem({
                    systems: [{
                        id: SYSTEM_IDENTIFIERS.SESSION_EXPIRATION,
                        value: {
                            id: sessionId,
                            notificationId,
                            expiresAt: session.expires_at,
                        },
                    }],
                    prepareRecordsOnly: false,
                });
            }
        }
        return {};
    } catch (e) {
        logError('scheduleExpiredNotification', e);
        await forceLogoutIfNecessary(serverUrl, e);
        return {error: e};
    }
};

export const sendPasswordResetEmail = async (serverUrl: string, email: string) => {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const response = await client.sendPasswordResetEmail(email);
        return {status: response.status};
    } catch (error) {
        logDebug('error on sendPasswordResetEmail', getFullErrorMessage(error));
        return {error};
    }
};

const completeSSOLogin = async (serverUrl: string, serverDisplayName: string, serverIdentifier: string, client: Client, userData?: UserProfile, skipChecks = false): Promise<LoginActionResponse> => {
    const database = DatabaseManager.appDatabase?.database;
    if (!database) {
        return {error: 'App database not found', failed: true};
    }

    try {
        // Setting up active database for this SSO login flow
        const server = await DatabaseManager.createServerDatabase({
            config: {
                dbName: serverUrl,
                serverUrl,
                identifier: serverIdentifier,
                displayName: serverDisplayName,
            },
        });
        if (!server) {
            return {error: 'Failed to create server database', failed: true};
        }

        const user = userData || await client.getMe();

        await server.operator.handleUsers({users: [user], prepareRecordsOnly: false});
        await server.operator.handleSystem({
            systems: [{
                id: Database.SYSTEM_IDENTIFIERS.CURRENT_USER_ID,
                value: user.id,
            }],
            prepareRecordsOnly: false,
        });
    } catch (error) {
        logDebug('error on ssoLogin', getFullErrorMessage(error));
        return {error, failed: true};
    }

    try {
        await addPushProxyVerificationStateFromLogin(serverUrl);
        resetServerSessionSyncConfirmation(serverUrl);
        await rotateAndroidServerSessionEpoch(serverUrl).catch(() => undefined);
        await clearAndroidDeferredPushSync(serverUrl).catch(() => undefined);
        const {error} = await loginEntry({serverUrl});
        await DatabaseManager.setActiveServerDatabase(serverUrl, {
            skipMAMEnrollmentCheck: skipChecks,
            skipJailbreakCheck: skipChecks,
            skipBiometricCheck: skipChecks,
        });
        return {error, failed: false};
    } catch (error) {
        return {error, failed: false};
    }
};

export const ssoLogin = async (serverUrl: string, serverDisplayName: string, serverIdentifier: string, bearerToken: string, csrfToken: string, preauthSecret?: string): Promise<LoginActionResponse> => {
    const client = NetworkManager.getClient(serverUrl);

    if (preauthSecret) {
        try {
            await noteLivePreauthSecretHeader(serverUrl, true);
        } catch (error) {
            return {error, failed: true};
        }
    }
    client.setClientCredentials(bearerToken, preauthSecret);
    client.setCSRFToken(csrfToken);

    const result = await completeSSOLogin(serverUrl, serverDisplayName, serverIdentifier, client);
    return result;
};

export const ssoLoginWithCodeExchange = async (serverUrl: string, serverDisplayName: string, serverIdentifier: string, loginCode: string, samlChallenge: Pick<SAMLChallenge, 'codeVerifier' | 'state'>, preauthSecret?: string): Promise<LoginActionResponse> => {
    const client = NetworkManager.getClient(serverUrl);
    let token: string;
    let csrf: string;
    try {
        ({token, csrf} = await client.exchangeSsoLoginCode(loginCode, samlChallenge.codeVerifier, samlChallenge.state));
    } catch (error) {
        logDebug('error on ssoLoginWithCodeExchange', getFullErrorMessage(error));
        return {error, failed: true};
    }

    if (preauthSecret) {
        try {
            await noteLivePreauthSecretHeader(serverUrl, true);
        } catch (error) {
            return {error, failed: true};
        }
    }
    client.setClientCredentials(token, preauthSecret);
    client.setCSRFToken(csrf);

    const result = await completeSSOLogin(serverUrl, serverDisplayName, serverIdentifier, client);
    return result;
};

export const nativeEntraLogin = async (serverUrl: string, serverDisplayName: string, serverIdentifier: string, intuneScope: string): Promise<LoginActionResponse> => {
    try {
        // Step 1: Acquire MSAL tokens with IntuneScope
        const tokens = await IntuneManager.login(serverUrl, [intuneScope]);
        const {accessToken, identity} = tokens;

        // Step 2: POST accessToken to /oauth/intune to exchange for session token
        const client = NetworkManager.getClient(serverUrl);
        const deviceToken = await getDeviceToken();
        const loginDeviceToken = getDeviceTokenForLogin(deviceToken);
        const voipDeviceToken = await getVoIPDeviceToken();
        let csrfToken: string;
        let userData: UserProfile | undefined;

        try {
            userData = await client.loginByIntune(accessToken, loginDeviceToken, voipDeviceToken);
            csrfToken = await getCSRFFromCookie(serverUrl);
        } catch (error) {
            if (isErrorWithStatusCode(error)) {
                switch (error.status_code) {
                    case 401: {
                        // Token expired/invalid - try refreshing
                        logDebug('nativeEntraLogin: Token expired, retrying');
                        const refreshedTokens = await IntuneManager.login(serverUrl, [intuneScope]);
                        userData = await client.loginByIntune(refreshedTokens.accessToken, loginDeviceToken, voipDeviceToken);
                        csrfToken = await getCSRFFromCookie(serverUrl);
                        break;
                    }
                    default:
                        // 400: LDAP user missing
                        // 409: User locked/disabled
                        // 428: Account creation blocked
                        // All other errors - throw for i18n handling
                        throw error;
                }
            } else {
                throw error;
            }
        }

        client.setCSRFToken(csrfToken);

        // Step 3: Complete SSO login flow (sets up database, etc.)
        const result = await completeSSOLogin(serverUrl, serverDisplayName, serverIdentifier, client, userData, true);
        if (result && !result.failed && deviceToken && !loginDeviceToken) {
            await syncSessionPropsForServer(serverUrl, {force: false});
        }

        // Step 4: Enroll in MAM if not already enrolled (if 412 was not triggered)
        if (result && !result.failed) {
            try {
                const isManaged = IntuneManager.isManagedServer(serverUrl);
                if (!isManaged) {
                    IntuneManager.enrollServer(serverUrl, identity);
                }
            } catch (error) {
                logWarning('Intune MAM enrollment failed, MAM protection may not be configured properly', error);
                throw error;
            }
        }

        return result;
    } catch (error) {
        logError('nativeEntraLogin failed', error);
        return {error, failed: true};
    }
};

export const getUserLoginType = async (serverUrl: string, loginId: string) => {
    try {
        const client = NetworkManager.getClient(serverUrl);
        return await client.getUserLoginType(loginId);
    } catch (error) {
        logError('error on getUserLoginType', getFullErrorMessage(error));
        return {error};
    }
};

const resolveServerUrl = async (serverUrl: string): Promise<{url: string} | {error: unknown}> => {
    const httpsHeadRequest = await getServerUrlAfterRedirect(serverUrl);
    if (httpsHeadRequest.error || !httpsHeadRequest.url) {
        if (isManagedHttpsServer(Emm.getManagedConfig<ManagedConfig>())) {
            return {error: httpsHeadRequest.error || new Error('HTTPS is required by EMM managed configuration')};
        }

        // Retry with HTTP
        const httpHeadRequest = await getServerUrlAfterRedirect(serverUrl, true);
        if (httpHeadRequest.error || !httpHeadRequest.url) {
            return {error: httpsHeadRequest.error || httpHeadRequest.error || 'empty server url'};
        }
        return {url: httpHeadRequest.url};
    }
    return {url: httpsHeadRequest.url};
};

export const magicLinkLogin = async (serverUrl: string, token: string): Promise<LoginActionResponse> => {
    if (isServerBlockedByManagedConfig(serverUrl, Emm.getManagedConfig<ManagedConfig>())) {
        return {error: new Error('Blocked by EMM managed configuration'), failed: true};
    }

    const resolved = await resolveServerUrl(serverUrl);
    if ('error' in resolved) {
        return {error: resolved.error, failed: true};
    }
    const serverUrlToUse = resolved.url;

    // Re-read live managed config after network resolution in case EMM policy tightened mid-request.
    if (isServerBlockedByManagedConfig(serverUrlToUse, Emm.getManagedConfig<ManagedConfig>(), {requireResolvedSchemeMatch: true})) {
        return {error: new Error('Blocked by EMM managed configuration'), failed: true};
    }

    const database = DatabaseManager.appDatabase?.database;
    if (!database) {
        return {error: 'App database not found', failed: true};
    }

    let magicDeviceId = '';
    try {
        const client = await NetworkManager.createClient(serverUrlToUse, undefined);
        const config = await client.getClientConfigOld();
        magicDeviceId = await getDeviceToken();
        const loginDeviceId = getDeviceTokenForLogin(magicDeviceId);
        const voipDeviceId = await getVoIPDeviceToken();
        const serverDisplayName = config.SiteName;

        const user = await client.loginByMagicLinkLogin(token, loginDeviceId, voipDeviceId);

        const server = await DatabaseManager.createServerDatabase({
            config: {
                dbName: serverUrlToUse,
                serverUrl: serverUrlToUse,
                identifier: config.DiagnosticId,
                displayName: serverDisplayName,
            },
        });

        await server?.operator.handleUsers({users: [user], prepareRecordsOnly: false});
        await server?.operator.handleSystem({
            systems: [{
                id: Database.SYSTEM_IDENTIFIERS.CURRENT_USER_ID,
                value: user.id,
            }],
            prepareRecordsOnly: false,
        });
        const csrfToken = await getCSRFFromCookie(serverUrlToUse);
        client.setCSRFToken(csrfToken);

        // Check push notification capability (similar to normal login flow)
        const pingResult = await doPing(
            serverUrlToUse,
            true, // verifyPushProxy
            undefined, // timeoutInterval
            undefined, // preauthSecret
            client, // client
        );
        if (!pingResult.error && pingResult.canReceiveNotifications) {
            const intl = getIntlShape(user.locale);
            await canReceiveNotifications(serverUrlToUse, pingResult.canReceiveNotifications as string, intl);
        }
    } catch (error) {
        return {error, failed: true};
    }

    try {
        await addPushProxyVerificationStateFromLogin(serverUrlToUse);
        resetServerSessionSyncConfirmation(serverUrlToUse);
        await rotateAndroidServerSessionEpoch(serverUrlToUse).catch(() => undefined);
        await clearAndroidDeferredPushSync(serverUrlToUse).catch(() => undefined);
        const {error} = await loginEntry({serverUrl: serverUrlToUse});
        if (magicDeviceId && !getDeviceTokenForLogin(magicDeviceId)) {
            await syncSessionPropsForServer(serverUrlToUse, {force: false});
        }
        await DatabaseManager.setActiveServerDatabase(serverUrlToUse);
        return {error, failed: false};
    } catch (error) {
        return {error, failed: false};
    }
};

const resolveMobileQrServerUrl = async (serverUrl: string): Promise<{url: string} | {error: unknown}> => {
    const httpsHeadRequest = await getServerUrlAfterRedirect(serverUrl, false);
    if (httpsHeadRequest.error || !httpsHeadRequest.url || !httpsHeadRequest.url.toLowerCase().startsWith('https://')) {
        return {error: httpsHeadRequest.error || new Error('HTTPS is required for mobile QR login')};
    }
    return {url: httpsHeadRequest.url};
};

export const getMobileQrLoginPreview = async (serverUrl: string, token: string): Promise<{preview: MobileQrLoginPreview; serverUrl: string} | {alreadySignedIn: string} | {emmDenied: true} | {error: unknown}> => {
    if (isServerBlockedByManagedConfig(serverUrl, Emm.getManagedConfig<ManagedConfig>())) {
        return {emmDenied: true};
    }

    const resolved = await resolveMobileQrServerUrl(serverUrl);
    if ('error' in resolved) {
        return {error: resolved.error};
    }

    // Re-read live managed config after network resolution in case EMM policy tightened mid-request.
    if (isServerBlockedByManagedConfig(resolved.url, Emm.getManagedConfig<ManagedConfig>(), {requireResolvedSchemeMatch: true})) {
        return {emmDenied: true};
    }

    // createClient replaces a loaded server's client, which would drop its credentials.
    const existingServerUrl = DatabaseManager.searchUrl(resolved.url);
    if (existingServerUrl) {
        return {alreadySignedIn: existingServerUrl};
    }

    try {
        const client = await NetworkManager.createClient(resolved.url, undefined);
        const preview = await client.getMobileQrLoginPreview(token);
        return {preview, serverUrl: resolved.url};
    } catch (error) {
        logDebug('error on getMobileQrLoginPreview', getFullErrorMessage(error));
        return {error};
    }
};

const mobileQrResolvedServerQueue = new Map<string, Promise<unknown>>();

const runSerializedMobileQrForResolvedServer = <T>(resolvedServerUrl: string, task: () => Promise<T>): Promise<T> => {
    const key = resolvedServerUrl.replace(/\/+$/, '').toLowerCase();
    const previous = mobileQrResolvedServerQueue.get(key) || Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    mobileQrResolvedServerQueue.set(key, tail);
    tail.then(() => {
        if (mobileQrResolvedServerQueue.get(key) === tail) {
            mobileQrResolvedServerQueue.delete(key);
        }
    });
    return run;
};

export const mobileQrLogin = async (serverUrl: string, token: string): Promise<LoginActionResponse & {alreadySignedIn?: string; emmDenied?: boolean; redeemAttempted?: boolean}> => {
    if (isServerBlockedByManagedConfig(serverUrl, Emm.getManagedConfig<ManagedConfig>())) {
        return {emmDenied: true, failed: true, redeemAttempted: false};
    }

    const resolved = await resolveMobileQrServerUrl(serverUrl);
    if ('error' in resolved) {
        return {error: resolved.error, failed: true, redeemAttempted: false};
    }
    const serverUrlToUse = resolved.url;

    // Re-read live managed config after network resolution in case EMM policy tightened mid-request.
    if (isServerBlockedByManagedConfig(serverUrlToUse, Emm.getManagedConfig<ManagedConfig>(), {requireResolvedSchemeMatch: true})) {
        return {emmDenied: true, failed: true, redeemAttempted: false};
    }

    return runSerializedMobileQrForResolvedServer(serverUrlToUse, async () => {
        if (isServerBlockedByManagedConfig(serverUrlToUse, Emm.getManagedConfig<ManagedConfig>(), {requireResolvedSchemeMatch: true})) {
            return {emmDenied: true, failed: true, redeemAttempted: false};
        }

        // Re-check after URL resolution and queue entry in case another sign-in completed while resolving redirects.
        const existingServerUrl = DatabaseManager.searchUrl(serverUrlToUse);
        if (existingServerUrl) {
            return {alreadySignedIn: existingServerUrl, failed: false, redeemAttempted: false};
        }

        const database = DatabaseManager.appDatabase?.database;
        if (!database) {
            return {error: 'App database not found', failed: true, redeemAttempted: false};
        }

        let client: Client | undefined;
        let config: ClientConfig;
        let user: UserProfile;
        let deviceId = '';
        let redeemAttempted = false;
        let credentialsStored = false;
        const rollbackPostRedeem = async (destroyDatabase: boolean) => {
            if (client) {
                try {
                    await client.logout();
                } catch {
                    // Best-effort server session revocation during rollback.
                }
            }
            NetworkManager.invalidateClient(serverUrlToUse);
            await removeServerCredentials(serverUrlToUse).catch(() => undefined);
            if (destroyDatabase) {
                await DatabaseManager.destroyServerDatabase(serverUrlToUse).catch(() => undefined);
            }
        };

        try {
            client = await NetworkManager.createClient(serverUrlToUse, undefined);
            config = await client.getClientConfigOld();
            deviceId = await getDeviceToken();
            const loginDeviceId = getDeviceTokenForLogin(deviceId);
            const voipDeviceId = await getVoIPDeviceToken();

            redeemAttempted = true;
            const {token: sessionToken, csrf} = await client.loginByMobileQrToken(token, loginDeviceId, voipDeviceId);
            credentialsStored = true;
            client.setClientCredentials(sessionToken, undefined);
            client.setCSRFToken(csrf);
            await setServerCredentials(serverUrlToUse, sessionToken);

            user = await client.getMe();

            // Check push notification capability (similar to normal login flow)
            const pingResult = await doPing(
                serverUrlToUse,
                true, // verifyPushProxy
                undefined, // timeoutInterval
                undefined, // preauthSecret
                client, // client
            );
            if (!pingResult.error && pingResult.canReceiveNotifications) {
                const intl = getIntlShape(user.locale);
                await canReceiveNotifications(serverUrlToUse, pingResult.canReceiveNotifications as string, intl);
            }
        } catch (error) {
            logDebug('error on mobileQrLogin', getFullErrorMessage(error));
            const hasClientAuth = Boolean(client?.requestHeaders?.[ClientConstants.HEADER_AUTH]);
            if (credentialsStored || (redeemAttempted && hasClientAuth)) {
                await rollbackPostRedeem(false);
            }
            return {error, failed: true, redeemAttempted};
        }

        const result = await completeSSOLogin(serverUrlToUse, config.SiteName, config.DiagnosticId, client, user);
        if (result.failed) {
            await rollbackPostRedeem(true);
            return {...result, redeemAttempted};
        }
        if (deviceId && !getDeviceTokenForLogin(deviceId)) {
            await syncSessionPropsForServer(serverUrlToUse, {force: false});
        }
        return {...result, redeemAttempted};
    });
};
