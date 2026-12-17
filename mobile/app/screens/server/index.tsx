// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm, {useManagedConfig} from '@mattermost/react-native-emm';
import {useNavigation} from 'expo-router';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {defineMessage, useIntl} from 'react-intl';
import {Alert, BackHandler, Modal, Platform, View} from 'react-native';
import {KeyboardAwareScrollView} from 'react-native-keyboard-controller';
import Animated from 'react-native-reanimated';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import urlParse from 'url-parse';

import {doPing} from '@actions/remote/general';
import {fetchConfigAndLicense} from '@actions/remote/systems';
import LocalConfig from '@assets/config.json';
import AppVersion from '@components/app_version';
import {Launch, DeepLink, Screens} from '@constants';
import DatabaseManager from '@database/manager';
import useDidMount from '@hooks/did_mount';
import {useScreenTransitionAnimation} from '@hooks/screen_transition_animation';
import {getAuthenticatedEntryScreen} from '@init/authenticated_route';
import {getServerCredentials} from '@init/credentials';
import PushNotifications from '@init/push_notifications';
import NetworkManager from '@managers/network_manager';
import SecurityManager from '@managers/security_manager';
import WebsocketManager from '@managers/websocket_manager';
import {getActiveServerUrl, getAllServers, getServerByDisplayName, getServerByIdentifier} from '@queries/app/servers';
import Background from '@screens/background';
import {navigateBack, navigateToRoot, navigateToScreen} from '@screens/navigation';
import ScanServerQr, {type ValidScannedQrResult} from '@screens/scan_server_qr';
import {completeMobileQrSignInNavigation} from '@screens/scan_server_qr/helpers';
import EphemeralStore from '@store/ephemeral_store';
import {alertInvalidDeepLink, handleDeepLink} from '@utils/deep_link';
import {getErrorMessage, preauthSecretInvalidMessage} from '@utils/errors';
import {canReceiveNotifications} from '@utils/push_proxy';
import {getLoginScreen, loginOptions} from '@utils/server';
import {
    getServerAttemptKey,
    isManagedHttpsServer,
    isManagedServerRestricted,
    isServerBlockedByManagedConfig,
    matchesManagedServer,
    normalizeServerInputUrl,
} from '@utils/server/managed_config';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {getServerUrlAfterRedirect, isValidUrl, removeProtocol, sanitizeUrl, stripTrailingSlashes} from '@utils/url';

import ServerForm from './form';
import ServerHeader from './header';

import type {DeepLinkWithData, LaunchProps} from '@typings/launch';

interface ServerProps extends LaunchProps {
    animated?: boolean;
    isModal?: boolean;
    theme: Theme;
}

type ConnectOptions = {
    displayName?: string;
    autoDeriveDisplayName?: boolean;
    preauthSecret?: string;
    disableBaseUrlRetry?: boolean;
    switchIfAlreadyConnected?: boolean;
    alertOnEmmDenied?: boolean;
    originalTargetUrl?: string;
};

const getFallbackDisplayName = (serverUrl: string) => {
    const parsed = urlParse(normalizeServerInputUrl(serverUrl));
    return parsed.hostname || removeProtocol(stripTrailingSlashes(serverUrl));
};

export const resolveAutoDisplayName = async (serverUrl: string, siteName?: string): Promise<string> => {
    const trimmedSiteName = siteName?.trim() || '';
    const fallbackHost = getFallbackDisplayName(serverUrl);
    const baseName = trimmedSiteName || fallbackHost;
    const normalizedTarget = getServerAttemptKey(serverUrl);

    const servers = await getAllServers();
    const takenNames = new Set(
        servers.
            filter((s) => s.lastActiveAt > 0 && getServerAttemptKey(s.url) !== normalizedTarget).
            map((s) => s.displayName.toLowerCase()),
    );

    if (!takenNames.has(baseName.toLowerCase())) {
        return baseName;
    }

    if (fallbackHost && baseName.toLowerCase() !== fallbackHost.toLowerCase()) {
        const withHost = `${baseName} (${fallbackHost})`;
        if (!takenNames.has(withHost.toLowerCase())) {
            return withHost;
        }
    }

    let suffix = 2;
    while (takenNames.has(`${baseName} (${suffix})`.toLowerCase())) {
        suffix += 1;
    }

    return `${baseName} (${suffix})`;
};

const defaultServerUrlMessage = defineMessage({
    id: 'mobile.server_url.empty',
    defaultMessage: 'Please enter a valid server URL',
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    appInfo: {
        color: changeOpacity(theme.centerChannelColor, 0.56),
    },
    appVersionContainer: {
        alignItems: 'center',
        paddingHorizontal: 20,
        marginTop: 24,
    },
    flex: {
        flex: 1,
    },
    scrollContainer: {
        alignItems: 'center',
        flexGrow: 1,
        justifyContent: 'center',
    },
}));

const Server = ({
    animated,
    displayName: defaultDisplayName,
    extra,
    isModal,
    launchType,
    launchError,
    serverUrl: defaultServerUrl,
    theme,
}: ServerProps) => {
    const navigation = useNavigation();
    const intl = useIntl();
    const managedConfig = useManagedConfig<ManagedConfig>();
    const [connecting, setConnecting] = useState(false);
    const [displayName, setDisplayName] = useState<string>('');
    const [buttonDisabled, setButtonDisabled] = useState(true);
    const [preauthSecret, setPreauthSecret] = useState<string>('');
    const [url, setUrl] = useState<string>('');
    const [displayNameError, setDisplayNameError] = useState<string | undefined>();
    const [urlError, setUrlError] = useState<string | undefined>();
    const [preauthSecretError, setPreauthSecretError] = useState<string | undefined>();
    const [showAdvancedOptions, setShowAdvancedOptions] = useState<boolean>(false);
    const [scannerVisible, setScannerVisible] = useState<boolean>(false);
    const [isScannedServer, setIsScannedServer] = useState<boolean>(false);
    const styles = getStyleSheet(theme);
    const {formatMessage} = intl;
    const disableServerUrl = isManagedServerRestricted(managedConfig);
    const additionalServer = launchType === Launch.AddServerFromDeepLink || launchType === Launch.AddServer;
    const mountedRef = useRef(true);
    const managedConfigRef = useRef(managedConfig);
    managedConfigRef.current = managedConfig;
    const attemptIdRef = useRef(0);
    const lastAutoConnectUrlRef = useRef<string | null>(null);
    const lastEmmDeniedUrlRef = useRef<string | null>(null);
    const lastTargetUrlRef = useRef<string | null>(null);
    const activeScannedUrlRef = useRef<string | null>(null);
    const pendingScannerActionRef = useRef<(() => void) | null>(null);
    const deepLinkServerUrl = (launchType === Launch.DeepLink || launchType === Launch.AddServerFromDeepLink) ? (extra as DeepLinkWithData | undefined)?.data?.serverUrl : undefined;
    const isServerDeepLink = (launchType === Launch.DeepLink || launchType === Launch.AddServerFromDeepLink) && extra?.type === DeepLink.Server && Boolean(deepLinkServerUrl);
    const isAutoDisplayNameEligible = isServerDeepLink || isScannedServer;

    const animatedStyles = useScreenTransitionAnimation(animated);

    const isAttemptCurrent = useCallback((attemptId: number) => {
        return mountedRef.current && attemptIdRef.current === attemptId;
    }, []);

    const cancelActiveAttempt = useCallback(() => {
        attemptIdRef.current += 1;
        activeScannedUrlRef.current = null;
        setConnecting(false);
    }, []);

    const getLiveManagedConfig = useCallback((): ManagedConfig | undefined => {
        const live = typeof Emm?.getManagedConfig === 'function' ? Emm.getManagedConfig<ManagedConfig>() : undefined;
        return live ?? managedConfigRef.current;
    }, []);

    const alertEmmDeniedOnce = useCallback((targetUrl: string, currentManagedConfig?: ManagedConfig) => {
        const deniedKey = getServerAttemptKey(targetUrl, currentManagedConfig);
        if (lastEmmDeniedUrlRef.current !== deniedKey) {
            lastEmmDeniedUrlRef.current = deniedKey;
            Alert.alert('', intl.formatMessage({
                id: 'mobile.server_url.deeplink.emm.denied',
                defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            }));
        }
    }, [intl]);

    useEffect(() => {
        let serverName: string | undefined = defaultDisplayName || managedConfig?.serverName || LocalConfig.DefaultServerName;
        let serverUrl: string | undefined = defaultServerUrl || managedConfig?.serverUrl || LocalConfig.DefaultServerUrl;
        let autoconnect = managedConfig?.allowOtherServers === 'false' || LocalConfig.AutoSelectServerUrl;
        let emmBlocked = false;
        let isDeepLinkTarget = false;

        if (launchType === Launch.DeepLink || launchType === Launch.AddServerFromDeepLink) {
            isDeepLinkTarget = Boolean(deepLinkServerUrl);
            if (isManagedServerRestricted(managedConfig)) {
                const isMatchingManagedServer = Boolean(
                    deepLinkServerUrl &&
                    matchesManagedServer(managedConfig!.serverUrl!, deepLinkServerUrl),
                );
                if (!isMatchingManagedServer || launchError) {
                    autoconnect = false;
                    emmBlocked = true;
                    serverUrl = managedConfig!.serverUrl;
                    const deniedKey = deepLinkServerUrl ? getServerAttemptKey(deepLinkServerUrl, managedConfig) : '__launch_error__';
                    if (lastEmmDeniedUrlRef.current !== deniedKey) {
                        lastEmmDeniedUrlRef.current = deniedKey;
                        Alert.alert('', intl.formatMessage({
                            id: 'mobile.server_url.deeplink.emm.denied',
                            defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
                        }));
                    }
                } else {
                    serverUrl = managedConfig!.serverUrl;
                    autoconnect = true;
                }
            } else if (deepLinkServerUrl) {
                autoconnect = true;
                serverUrl = deepLinkServerUrl;
                if (managedConfig?.serverUrl && !matchesManagedServer(managedConfig.serverUrl, deepLinkServerUrl)) {
                    // Do not inherit a default managed serverName when connecting to a different deep-link server.
                    serverName = defaultDisplayName || undefined;
                }
            }
        } else if (launchType === Launch.AddServer) {
            serverName = defaultDisplayName;
            serverUrl = defaultServerUrl;
        }

        const nextTargetKey = serverUrl ? getServerAttemptKey(serverUrl, managedConfig) : null;
        const targetChanged = Boolean(nextTargetKey && lastTargetUrlRef.current && lastTargetUrlRef.current !== nextTargetKey);
        if (nextTargetKey) {
            lastTargetUrlRef.current = nextTargetKey;
        }

        if (targetChanged) {
            // Invalidate any in-flight connection attempt for the previous server target.
            cancelActiveAttempt();
        }

        if (serverUrl) {
            // If a server Url is set by the managed or local configuration, use it.
            setUrl(serverUrl);
            setUrlError(undefined);
            setPreauthSecretError(undefined);
            if (targetChanged || isDeepLinkTarget) {
                // Never carry a preauth secret (or stale form state) across a new deep-link target.
                setPreauthSecret('');
                setShowAdvancedOptions(false);
                setDisplayNameError(undefined);
                if (!serverName) {
                    setDisplayName('');
                }
            }
        }

        if (serverName) {
            setDisplayName(serverName);
        }

        if (emmBlocked) {
            cancelActiveAttempt();
            return;
        }

        const canAutoConnect = Boolean(
            serverUrl &&
            autoconnect &&
            (serverName || isServerDeepLink) &&
            !DatabaseManager.searchUrl(serverUrl),
        );

        if (canAutoConnect && serverUrl) {
            const autoConnectKey = getServerAttemptKey(serverUrl, managedConfig);
            if (lastAutoConnectUrlRef.current !== autoConnectKey) {
                lastAutoConnectUrlRef.current = autoConnectKey;
                handleConnect(serverUrl, {
                    displayName: serverName || undefined,
                    autoDeriveDisplayName: isServerDeepLink && !serverName,
                    preauthSecret: '',
                    disableBaseUrlRetry: isServerDeepLink,
                });
            }
        }

        // We only want to handle connect when a smaller set of variables change
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [managedConfig?.allowOtherServers, managedConfig?.serverUrl, managedConfig?.serverName, defaultServerUrl, deepLinkServerUrl, launchType, launchError, isServerDeepLink]);

    useEffect(() => {
        setButtonDisabled(!url?.trim() || Boolean(displayNameError || urlError || preauthSecretError));
    }, [url, displayNameError, urlError, preauthSecretError]);

    useEffect(() => {
        if (disableServerUrl && scannerVisible) {
            pendingScannerActionRef.current = null;
            setScannerVisible(false);
        }

        const activeScannedUrl = activeScannedUrlRef.current;
        if (activeScannedUrl && isServerBlockedByManagedConfig(activeScannedUrl, managedConfig)) {
            cancelActiveAttempt();
            setIsScannedServer(false);
            setUrlError(intl.formatMessage({
                id: 'mobile.server_url.deeplink.emm.denied',
                defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            }));
            setButtonDisabled(true);
            alertEmmDeniedOnce(activeScannedUrl, managedConfig);
        }
    }, [alertEmmDeniedOnce, cancelActiveAttempt, disableServerUrl, intl, managedConfig, scannerVisible]);

    useEffect(() => {
        const unsubscribeBlur = navigation.addListener('blur', () => {
            pendingScannerActionRef.current = null;
            setScannerVisible(false);
        });

        return unsubscribeBlur;
    }, [navigation]);

    useEffect(() => {
        const unsubscribe = navigation.addListener('beforeRemove', (e) => {
            if (e.data.action.type === 'POP' || e.data.action.type === 'GO_BACK') {
                if (url && !DatabaseManager.searchUrl(url)) {
                    NetworkManager.invalidateClient(url);
                }
            }
        });

        return unsubscribe;
    }, [navigation, url]);

    useDidMount(() => {
        mountedRef.current = true;
        const backHandler = BackHandler.addEventListener('hardwareBackPress', () => {
            if (LocalConfig.ShowOnboarding && animated) {
                navigateBack();
                return true;
            }

            if (isModal) {
                navigateBack();
                return true;
            }

            return false;
        });

        const registerTimeout = setTimeout(() => {
            PushNotifications.registerIfNeeded();
        }, 500);

        return () => {
            mountedRef.current = false;
            attemptIdRef.current += 1;
            activeScannedUrlRef.current = null;
            pendingScannerActionRef.current = null;
            backHandler.remove();
            clearTimeout(registerTimeout);
        };
    });

    const displayLogin = (serverUrl: string, config: ClientConfig, license: ClientLicense, resolvedDisplayName?: string, attemptPreauthSecret?: string) => {
        const {enabledSSOs, hasLoginForm, ssoOptions} = loginOptions(config, license);
        const {screen, ssoType} = getLoginScreen(enabledSSOs, hasLoginForm);
        const serverDisplayName = resolvedDisplayName || displayName;
        const trimmedSecret = (attemptPreauthSecret === undefined ? preauthSecret : attemptPreauthSecret).trim();
        if (trimmedSecret) {
            // Not persisted until a session exists — keep out of Expo Router params.
            EphemeralStore.setPendingPreauthSecret(serverUrl, trimmedSecret);
        } else {
            EphemeralStore.clearPendingPreauthSecret(serverUrl);
        }
        const passProps = {
            config,
            extra,
            hasLoginForm,
            launchError,
            launchType,
            license,
            serverDisplayName,
            serverUrl,
            ssoOptions,
            ssoType,
            theme,
            isModal,
        };

        // if deeplink is of type server removing the deeplink info on new login
        if (extra?.type === DeepLink.Server) {
            passProps.extra = undefined;
            passProps.launchType = Launch.Normal;
        }

        navigateToScreen(screen, passProps);
        setConnecting(false);
        setButtonDisabled(false);
        setUrl(serverUrl);
        if (resolvedDisplayName) {
            setDisplayName(resolvedDisplayName);
        }
    };

    const handleConnect = async (manualUrl?: string, options?: ConnectOptions) => {
        const isProgrammaticConnect = typeof manualUrl === 'string';
        if (buttonDisabled && !isProgrammaticConnect) {
            return;
        }

        if (connecting && !isProgrammaticConnect) {
            cancelActiveAttempt();
            return;
        }

        const serverUrl = isProgrammaticConnect ? manualUrl : url;
        if (!serverUrl || serverUrl.trim() === '') {
            setUrlError(formatMessage(defaultServerUrlMessage));
            return;
        }

        if (!isServerUrlValid(serverUrl)) {
            return;
        }

        if (displayNameError) {
            setDisplayNameError(undefined);
        }

        if (urlError) {
            setUrlError(undefined);
        }

        // Bind a unique attempt ID BEFORE any async lookup so unmount or a new deep link cancels stale completions.
        const attemptId = attemptIdRef.current + 1;
        attemptIdRef.current = attemptId;
        setConnecting(true);

        const effectiveDisplayName = options?.displayName ?? displayName;
        const autoDeriveDisplayName = Boolean(options?.autoDeriveDisplayName || !effectiveDisplayName.trim());
        const attemptPreauthSecret = (options?.preauthSecret === undefined ? preauthSecret : options.preauthSecret).trim();

        if (!autoDeriveDisplayName) {
            const server = await getServerByDisplayName(effectiveDisplayName);
            if (!isAttemptCurrent(attemptId)) {
                return;
            }
            const credentials = await getServerCredentials(serverUrl);
            if (!isAttemptCurrent(attemptId)) {
                return;
            }
            if (server && server.lastActiveAt > 0 && credentials?.token) {
                setButtonDisabled(true);
                setDisplayNameError(formatMessage({
                    id: 'mobile.server_name.exists',
                    defaultMessage: 'You are using this name for another server.',
                }));
                setConnecting(false);
                return;
            }
        }

        pingServer(serverUrl, true, {
            displayName: effectiveDisplayName || undefined,
            autoDeriveDisplayName,
            preauthSecret: attemptPreauthSecret,
            disableBaseUrlRetry: options?.disableBaseUrlRetry ?? isAutoDisplayNameEligible,
            switchIfAlreadyConnected: options?.switchIfAlreadyConnected ?? isAutoDisplayNameEligible,
            alertOnEmmDenied: options?.alertOnEmmDenied,
            originalTargetUrl: options?.originalTargetUrl,
        }, attemptId);
    };

    const flushPendingScannerAction = useCallback(() => {
        const action = pendingScannerActionRef.current;
        pendingScannerActionRef.current = null;
        if (action && mountedRef.current) {
            action();
        }
    }, []);

    const scheduleAfterScannerDismiss = useCallback((action: () => void) => {
        if (Platform.OS === 'ios') {
            // Wait for UIKit's Modal onDismiss callback so immediate alerts/navigation are never lost behind the dismissing modal.
            pendingScannerActionRef.current = action;
            return;
        }
        action();
    }, []);

    const processScannedQr = async (scanned: ValidScannedQrResult) => {
        if (!mountedRef.current) {
            return;
        }

        const currentManagedConfig = getLiveManagedConfig();

        if (scanned.type === 'mobile_qr_login') {
            cancelActiveAttempt();
            if (isServerBlockedByManagedConfig(scanned.serverUrl, currentManagedConfig)) {
                alertEmmDeniedOnce(scanned.serverUrl, currentManagedConfig);
                return;
            }
            const existingQrServerUrl = DatabaseManager.searchUrl(scanned.serverUrl);
            if (existingQrServerUrl && isServerBlockedByManagedConfig(existingQrServerUrl, currentManagedConfig, {requireResolvedSchemeMatch: true})) {
                alertEmmDeniedOnce(existingQrServerUrl, currentManagedConfig);
                return;
            }
            const result = await handleDeepLink(scanned.deepLink, intl);
            if (result.signedIn) {
                await completeMobileQrSignInNavigation(result.needsEntry);
            } else if (mountedRef.current && result.error && !result.alertShown) {
                alertInvalidDeepLink(intl);
            }
            return;
        }

        if (isServerBlockedByManagedConfig(scanned.serverUrl, currentManagedConfig)) {
            cancelActiveAttempt();
            alertEmmDeniedOnce(scanned.serverUrl, currentManagedConfig);
            return;
        }

        const existingServerUrl = DatabaseManager.searchUrl(scanned.serverUrl);
        if (existingServerUrl) {
            if (isServerBlockedByManagedConfig(existingServerUrl, currentManagedConfig, {requireResolvedSchemeMatch: true})) {
                cancelActiveAttempt();
                alertEmmDeniedOnce(existingServerUrl, currentManagedConfig);
                return;
            }

            cancelActiveAttempt();
            activeScannedUrlRef.current = scanned.serverUrl;
            const switchAttemptId = attemptIdRef.current;
            const currentActiveUrl = await getActiveServerUrl();
            if (!isAttemptCurrent(switchAttemptId)) {
                return;
            }
            let switchBlockedByEmm = false;
            const isSwitchAllowed = () => {
                if (!isAttemptCurrent(switchAttemptId)) {
                    return false;
                }
                const liveConfig = getLiveManagedConfig();
                if (
                    isServerBlockedByManagedConfig(scanned.serverUrl, liveConfig) ||
                    isServerBlockedByManagedConfig(existingServerUrl, liveConfig, {requireResolvedSchemeMatch: true})
                ) {
                    switchBlockedByEmm = true;
                    return false;
                }
                return true;
            };
            const postLookupConfig = getLiveManagedConfig();
            if (
                isServerBlockedByManagedConfig(scanned.serverUrl, postLookupConfig) ||
                isServerBlockedByManagedConfig(existingServerUrl, postLookupConfig, {requireResolvedSchemeMatch: true})
            ) {
                cancelActiveAttempt();
                alertEmmDeniedOnce(existingServerUrl, postLookupConfig);
                return;
            }
            if (existingServerUrl !== currentActiveUrl) {
                await DatabaseManager.setActiveServerDatabase(existingServerUrl, {shouldActivate: isSwitchAllowed});
                if (!isAttemptCurrent(switchAttemptId)) {
                    return;
                }
                const postWriteConfig = getLiveManagedConfig();
                if (
                    switchBlockedByEmm ||
                    isServerBlockedByManagedConfig(scanned.serverUrl, postWriteConfig) ||
                    isServerBlockedByManagedConfig(existingServerUrl, postWriteConfig, {requireResolvedSchemeMatch: true})
                ) {
                    cancelActiveAttempt();
                    alertEmmDeniedOnce(existingServerUrl, postWriteConfig);
                    return;
                }
                WebsocketManager.initializeClient(existingServerUrl, 'DeepLink');
            }
            activeScannedUrlRef.current = null;
            if (isModal) {
                await navigateToRoot();
            } else {
                const targetScreen = await getAuthenticatedEntryScreen(existingServerUrl, Screens.HOME);
                if (!isAttemptCurrent(switchAttemptId)) {
                    return;
                }
                navigateToScreen(targetScreen, {launchType: Launch.Normal, serverUrl: existingServerUrl}, true);
            }
            return;
        }

        cancelActiveAttempt();
        activeScannedUrlRef.current = scanned.serverUrl;
        setIsScannedServer(true);
        setUrl(scanned.serverUrl);
        setDisplayName('');
        setPreauthSecret('');
        setShowAdvancedOptions(false);
        setUrlError(undefined);
        setDisplayNameError(undefined);
        setPreauthSecretError(undefined);
        lastTargetUrlRef.current = getServerAttemptKey(scanned.serverUrl, currentManagedConfig);

        handleConnect(scanned.serverUrl, {
            displayName: undefined,
            autoDeriveDisplayName: true,
            preauthSecret: '',
            disableBaseUrlRetry: true,
            switchIfAlreadyConnected: true,
            alertOnEmmDenied: true,
            originalTargetUrl: scanned.serverUrl,
        });
    };

    const processScannedQrRef = useRef(processScannedQr);
    processScannedQrRef.current = processScannedQr;

    const handleOpenScanner = useCallback(() => {
        if (disableServerUrl || connecting) {
            return;
        }
        setScannerVisible(true);
    }, [connecting, disableServerUrl]);

    const handleCloseScanner = useCallback(() => {
        pendingScannerActionRef.current = null;
        setScannerVisible(false);
    }, []);

    const handleQrScanned = useCallback((scanned: ValidScannedQrResult) => {
        setScannerVisible(false);
        scheduleAfterScannerDismiss(() => {
            processScannedQrRef.current(scanned);
        });
    }, [scheduleAfterScannerDismiss]);

    const handleDisplayNameTextChanged = useCallback((text: string) => {
        setDisplayName(text);
        setDisplayNameError(undefined);
    }, []);

    const handleUrlTextChanged = useCallback((text: string) => {
        if (activeScannedUrlRef.current || isScannedServer) {
            cancelActiveAttempt();
            setIsScannedServer(false);
        }
        setUrlError(undefined);
        setUrl(text);
    }, [cancelActiveAttempt, isScannedServer]);

    const handlePreauthSecretTextChanged = useCallback((text: string) => {
        setPreauthSecret(text);

        // Clear any connection errors when preauth secret is modified
        if (urlError) {
            setUrlError(undefined);
        }
        if (preauthSecretError) {
            setPreauthSecretError(undefined);
        }
    }, [urlError, preauthSecretError]);

    const isServerUrlValid = (serverUrl?: string) => {
        const normalized = normalizeServerInputUrl(serverUrl ?? url);
        const testUrl = sanitizeUrl(normalized);
        if (!isValidUrl(testUrl)) {
            setUrlError(intl.formatMessage({
                id: 'mobile.server_url.invalid_format',
                defaultMessage: 'URL must start with http:// or https://',
            }));
            return false;
        }
        return true;
    };

    // If the URL has a path (e.g. a pasted channel URL), retry with the last path
    // segment stripped so we fall back to the server's base URL.
    const retryWithBaseUrl = (currentUrl: string, connectOptions: ConnectOptions | undefined, attemptId: number) => {
        if (urlParse(currentUrl).pathname === '/') {
            return false;
        }
        pingServer(currentUrl.substring(0, currentUrl.lastIndexOf('/')), true, connectOptions, attemptId);
        return true;
    };

    const pingServer = async (pingUrl: string, retryWithHttp = true, connectOptions?: ConnectOptions, attemptId = attemptIdRef.current) => {
        if (!isAttemptCurrent(attemptId)) {
            return;
        }
        setConnecting(true);

        const normalizedPingUrl = normalizeServerInputUrl(pingUrl, !retryWithHttp);
        const attemptPreauthSecret = (connectOptions?.preauthSecret ?? '').trim();

        const headRequest = await getServerUrlAfterRedirect(normalizedPingUrl, !retryWithHttp, attemptPreauthSecret || undefined);
        if (!isAttemptCurrent(attemptId)) {
            return;
        }

        const liveManagedConfig = getLiveManagedConfig();
        const originalTargetUrl = connectOptions?.originalTargetUrl ?? activeScannedUrlRef.current;

        if (originalTargetUrl && isServerBlockedByManagedConfig(originalTargetUrl, liveManagedConfig)) {
            activeScannedUrlRef.current = null;
            setUrlError(intl.formatMessage({
                id: 'mobile.server_url.deeplink.emm.denied',
                defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            }));
            setButtonDisabled(true);
            setConnecting(false);
            if (connectOptions?.alertOnEmmDenied) {
                alertEmmDeniedOnce(originalTargetUrl, liveManagedConfig);
            }
            return;
        }

        if (!headRequest.url) {
            if (retryWithHttp && !isManagedHttpsServer(liveManagedConfig)) {
                const nurl = normalizedPingUrl.replace(/^https:/i, 'http:');
                pingServer(nurl, false, connectOptions, attemptId);
            } else {
                activeScannedUrlRef.current = null;
                setUrlError(getErrorMessage(headRequest.error, intl));
                setButtonDisabled(true);
                setConnecting(false);
            }
            return;
        }

        if (isServerBlockedByManagedConfig(headRequest.url, liveManagedConfig, {requireResolvedSchemeMatch: true})) {
            activeScannedUrlRef.current = null;
            setUrlError(intl.formatMessage({
                id: 'mobile.server_url.deeplink.emm.denied',
                defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            }));
            setButtonDisabled(true);
            setConnecting(false);
            if (connectOptions?.alertOnEmmDenied) {
                alertEmmDeniedOnce(headRequest.url, liveManagedConfig);
            }
            return;
        }

        // Recheck loaded sessions BEFORE doPing so a redirect alias never replaces an authenticated client with a tokenless one.
        const existingResolvedServerUrl = DatabaseManager.searchUrl(headRequest.url);
        if (existingResolvedServerUrl) {
            if (isServerBlockedByManagedConfig(existingResolvedServerUrl, liveManagedConfig, {requireResolvedSchemeMatch: true})) {
                activeScannedUrlRef.current = null;
                setUrlError(intl.formatMessage({
                    id: 'mobile.server_url.deeplink.emm.denied',
                    defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
                }));
                setButtonDisabled(true);
                setConnecting(false);
                if (connectOptions?.alertOnEmmDenied) {
                    alertEmmDeniedOnce(existingResolvedServerUrl, liveManagedConfig);
                }
                return;
            }
            setConnecting(false);
            if (connectOptions?.switchIfAlreadyConnected ?? isAutoDisplayNameEligible) {
                const currentActiveUrl = await getActiveServerUrl();
                if (!isAttemptCurrent(attemptId)) {
                    return;
                }
                const isResolvedSwitchBlocked = (liveConfig?: ManagedConfig) => Boolean(
                    (originalTargetUrl && isServerBlockedByManagedConfig(originalTargetUrl, liveConfig)) ||
                    isServerBlockedByManagedConfig(headRequest.url, liveConfig, {requireResolvedSchemeMatch: true}) ||
                    isServerBlockedByManagedConfig(existingResolvedServerUrl, liveConfig, {requireResolvedSchemeMatch: true}),
                );
                let switchBlockedByEmm = false;
                const isSwitchAllowed = () => {
                    if (!isAttemptCurrent(attemptId)) {
                        return false;
                    }
                    if (isResolvedSwitchBlocked(getLiveManagedConfig())) {
                        switchBlockedByEmm = true;
                        return false;
                    }
                    return true;
                };
                const postLookupConfig = getLiveManagedConfig();
                if (isResolvedSwitchBlocked(postLookupConfig)) {
                    activeScannedUrlRef.current = null;
                    setUrlError(intl.formatMessage({
                        id: 'mobile.server_url.deeplink.emm.denied',
                        defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
                    }));
                    setButtonDisabled(true);
                    if (connectOptions?.alertOnEmmDenied) {
                        alertEmmDeniedOnce(originalTargetUrl || existingResolvedServerUrl, postLookupConfig);
                    }
                    return;
                }
                if (existingResolvedServerUrl !== currentActiveUrl) {
                    await DatabaseManager.setActiveServerDatabase(existingResolvedServerUrl, {shouldActivate: isSwitchAllowed});
                    if (!isAttemptCurrent(attemptId)) {
                        return;
                    }
                    const postWriteConfig = getLiveManagedConfig();
                    if (switchBlockedByEmm || isResolvedSwitchBlocked(postWriteConfig)) {
                        activeScannedUrlRef.current = null;
                        setUrlError(intl.formatMessage({
                            id: 'mobile.server_url.deeplink.emm.denied',
                            defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
                        }));
                        setButtonDisabled(true);
                        if (connectOptions?.alertOnEmmDenied) {
                            alertEmmDeniedOnce(originalTargetUrl || existingResolvedServerUrl, postWriteConfig);
                        }
                        return;
                    }
                    WebsocketManager.initializeClient(existingResolvedServerUrl, 'DeepLink');
                }
                activeScannedUrlRef.current = null;
                if (isModal) {
                    await navigateToRoot();
                } else {
                    const targetScreen = await getAuthenticatedEntryScreen(existingResolvedServerUrl, Screens.HOME);
                    if (!isAttemptCurrent(attemptId)) {
                        return;
                    }
                    navigateToScreen(targetScreen, {launchType: Launch.Normal, serverUrl: existingResolvedServerUrl}, true);
                }
                return;
            }
            activeScannedUrlRef.current = null;
            setButtonDisabled(true);
            setUrlError(formatMessage({
                id: 'mobile.server_identifier.exists',
                defaultMessage: 'You are already connected to this server.',
            }));
            return;
        }

        const result = await doPing(
            headRequest.url,
            true, // verifyPushProxy
            liveManagedConfig?.timeout ? parseInt(liveManagedConfig.timeout, 10) : undefined, // timeoutInterval
            attemptPreauthSecret || undefined, // preauthSecret
        );

        if (!isAttemptCurrent(attemptId)) {
            return;
        }

        if (result.error) {
            if (result.isPreauthError) {
                setPreauthSecretError(intl.formatMessage(preauthSecretInvalidMessage));
                setShowAdvancedOptions(true);
            } else {
                setUrlError(getErrorMessage(result.error, intl));
            }
            setButtonDisabled(true);
            setConnecting(false);
            return;
        }

        // NOTE: canReceiveNotifications is deferred until AFTER displayLogin (below).
        // Calling it here presents a UIAlertController on the server screen while
        // the connect flow continues in parallel; on iOS 26.x the subsequent
        // Navigation.push to LoginScreen races with the still-visible alert and
        // occasionally loses the push, leaving the user stranded on the server
        // screen. Capturing the verification token here and firing the alert
        // post-navigation eliminates the race — the alert then renders over the
        // login screen, which is non-blocking because the RN-Navigation transition
        // has already completed.
        const pushProxyVerification = result.canReceiveNotifications as string;

        const data = await fetchConfigAndLicense(headRequest.url, true);
        if (!isAttemptCurrent(attemptId)) {
            return;
        }

        if (data.error) {
            if (!connectOptions?.disableBaseUrlRetry && retryWithBaseUrl(headRequest.url, connectOptions, attemptId)) {
                return;
            }
            setButtonDisabled(true);
            setUrlError(getErrorMessage(data.error, intl));
            setConnecting(false);
            return;
        }

        if (!data.config?.DiagnosticId) {
            if (!connectOptions?.disableBaseUrlRetry && retryWithBaseUrl(headRequest.url, connectOptions, attemptId)) {
                return;
            }
            setUrlError(formatMessage({
                id: 'mobile.diagnostic_id.empty',
                defaultMessage: 'A DiagnosticId value is missing for this server. Contact your system admin to review this value and restart the server.',
            }));
            setConnecting(false);
            return;
        }

        if (data.config.MobileJailbreakProtection === 'true') {
            const isJailbroken = await SecurityManager.isDeviceJailbroken(headRequest.url, data.config.SiteName);
            if (!isAttemptCurrent(attemptId)) {
                return;
            }
            if (isJailbroken) {
                setConnecting(false);
                return;
            }
        }

        if (data.config.MobileEnableBiometrics === 'true') {
            const biometricsResult = await SecurityManager.authenticateWithBiometrics(headRequest.url, data.config.SiteName);
            if (!isAttemptCurrent(attemptId)) {
                return;
            }
            if (!biometricsResult) {
                setConnecting(false);
                return;
            }
        }

        const server = await getServerByIdentifier(data.config.DiagnosticId);
        if (!isAttemptCurrent(attemptId)) {
            return;
        }
        const credentials = await getServerCredentials(headRequest.url);
        if (!isAttemptCurrent(attemptId)) {
            return;
        }

        if (server && server.lastActiveAt > 0 && credentials?.token) {
            setButtonDisabled(true);
            setConnecting(false);
            setUrlError(formatMessage({
                id: 'mobile.server_identifier.exists',
                defaultMessage: 'You are already connected to this server.',
            }));
            return;
        }

        const resolvedDisplayName = connectOptions?.autoDeriveDisplayName ? await resolveAutoDisplayName(headRequest.url, data.config.SiteName) : (connectOptions?.displayName || displayName);
        if (!isAttemptCurrent(attemptId)) {
            return;
        }

        const finalManagedConfig = getLiveManagedConfig();
        if (
            (originalTargetUrl && isServerBlockedByManagedConfig(originalTargetUrl, finalManagedConfig)) ||
            isServerBlockedByManagedConfig(headRequest.url, finalManagedConfig, {requireResolvedSchemeMatch: true})
        ) {
            activeScannedUrlRef.current = null;
            setUrlError(intl.formatMessage({
                id: 'mobile.server_url.deeplink.emm.denied',
                defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            }));
            setButtonDisabled(true);
            setConnecting(false);
            if (connectOptions?.alertOnEmmDenied) {
                alertEmmDeniedOnce(originalTargetUrl || headRequest.url, finalManagedConfig);
            }
            return;
        }

        activeScannedUrlRef.current = null;
        setConnecting(false);
        displayLogin(headRequest.url, data.config!, data.license!, resolvedDisplayName, attemptPreauthSecret);

        // Fire the push-proxy verification alert AFTER the RNN transition to
        // LoginScreen has FULLY settled. We use setTimeout (not
        // InteractionManager.runAfterInteractions) because RN-Navigation's
        // Navigation.push is a native-side operation that is NOT tracked by the
        // JS-side InteractionManager — runAfterInteractions would fire immediately
        // (before the native push completes) and the UIAlertController would still
        // present on the server screen.
        //
        // This prevents the iOS 26.x race where a UIAlertController presented on
        // the server screen blocks or drops the subsequent Navigation.push,
        // leaving the user stranded on the server screen. Acknowledgement
        // persistence (via the Okay button callback in handleAlertResponse) is
        // unaffected — the alert still targets the same serverUrl, it just
        // renders on the login screen instead of the server screen.
        setTimeout(() => {
            canReceiveNotifications(headRequest.url, pushProxyVerification, intl);
        }, 1000);
    };

    return (
        <View
            style={styles.flex}
            testID='server.screen'
        >
            <Background theme={theme}/>
            <Animated.View
                key={'server_content'}
                style={[styles.flex, animatedStyles]}
            >
                <KeyboardAwareScrollView
                    bounces={false}
                    contentContainerStyle={styles.scrollContainer}
                    bottomOffset={62}
                    keyboardDismissMode='on-drag'
                    keyboardShouldPersistTaps='handled'
                    scrollToOverflowEnabled={true}
                    style={styles.flex}
                    mode='layout'
                >
                    <ServerHeader
                        additionalServer={additionalServer}
                        showPersonalQr={!disableServerUrl && !isScannedServer}
                        theme={theme}
                    />
                    <ServerForm
                        autoFocus={additionalServer && Boolean(url)}
                        buttonDisabled={buttonDisabled}
                        connecting={connecting}
                        displayName={displayName}
                        displayNameError={displayNameError}
                        disableServerUrl={disableServerUrl}
                        handleConnect={handleConnect}
                        handleDisplayNameTextChanged={handleDisplayNameTextChanged}
                        handlePreauthSecretTextChanged={handlePreauthSecretTextChanged}
                        handleUrlTextChanged={handleUrlTextChanged}
                        onScanQr={handleOpenScanner}
                        scannedServer={isScannedServer}
                        preauthSecret={preauthSecret}
                        preauthSecretError={preauthSecretError}
                        setShowAdvancedOptions={setShowAdvancedOptions}
                        showAdvancedOptions={showAdvancedOptions}
                        theme={theme}
                        url={url}
                        urlError={urlError}
                    />
                    <View style={styles.appVersionContainer}>
                        <AppVersion
                            textStyle={styles.appInfo}
                            isWrapped={false}
                        />
                    </View>
                </KeyboardAwareScrollView>
            </Animated.View>
            <Modal
                animationType='slide'
                onDismiss={flushPendingScannerAction}
                onRequestClose={handleCloseScanner}
                presentationStyle='fullScreen'
                statusBarTranslucent={true}
                testID='server.scan_qr.modal'
                visible={scannerVisible}
            >
                {scannerVisible && (
                    <SafeAreaProvider>
                        <ScanServerQr
                            onClose={handleCloseScanner}
                            onScanned={handleQrScanned}
                            theme={theme}
                        />
                    </SafeAreaProvider>
                )}
            </Modal>
        </View>
    );
};

export default Server;
