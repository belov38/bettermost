// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import {useNavigation} from 'expo-router';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {defineMessage, useIntl} from 'react-intl';
import {Alert, BackHandler, View} from 'react-native';
import {KeyboardAwareScrollView} from 'react-native-keyboard-controller';
import Animated from 'react-native-reanimated';
import urlParse from 'url-parse';

import {doPing} from '@actions/remote/general';
import {fetchConfigAndLicense} from '@actions/remote/systems';
import LocalConfig from '@assets/config.json';
import AppVersion from '@components/app_version';
import {Launch, DeepLink} from '@constants';
import DatabaseManager from '@database/manager';
import useDidMount from '@hooks/did_mount';
import {useScreenTransitionAnimation} from '@hooks/screen_transition_animation';
import {getServerCredentials} from '@init/credentials';
import PushNotifications from '@init/push_notifications';
import NetworkManager from '@managers/network_manager';
import SecurityManager from '@managers/security_manager';
import {getAllServers, getServerByDisplayName, getServerByIdentifier} from '@queries/app/servers';
import Background from '@screens/background';
import {navigateBack, navigateToScreen} from '@screens/navigation';
import EphemeralStore from '@store/ephemeral_store';
import {getErrorMessage, preauthSecretInvalidMessage} from '@utils/errors';
import {canReceiveNotifications} from '@utils/push_proxy';
import {getLoginScreen, loginOptions} from '@utils/server';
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
};

let cancelPing: undefined | (() => void);

const normalizeServerUrlForCompare = (value: string) => removeProtocol(value).replace(/\/+$/, '').toLowerCase();

const getFallbackDisplayName = (serverUrl: string) => {
    const parsed = urlParse(serverUrl);
    return parsed.hostname || removeProtocol(stripTrailingSlashes(serverUrl));
};

export const resolveAutoDisplayName = async (serverUrl: string, siteName?: string): Promise<string> => {
    const trimmedSiteName = siteName?.trim() || '';
    const fallbackHost = getFallbackDisplayName(serverUrl);
    const baseName = trimmedSiteName || fallbackHost;
    const normalizedTarget = normalizeServerUrlForCompare(serverUrl);

    const servers = await getAllServers();
    const takenNames = new Set(
        servers.
            filter((s) => s.lastActiveAt > 0 && normalizeServerUrlForCompare(s.url) !== normalizedTarget).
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
    const styles = getStyleSheet(theme);
    const {formatMessage} = intl;
    const disableServerUrl = Boolean(managedConfig?.allowOtherServers === 'false' && managedConfig?.serverUrl);
    const additionalServer = launchType === Launch.AddServerFromDeepLink || launchType === Launch.AddServer;
    const lastAutoConnectUrlRef = useRef<string | null>(null);
    const lastEmmDeniedUrlRef = useRef<string | null>(null);
    const deepLinkServerUrl = (launchType === Launch.DeepLink || launchType === Launch.AddServerFromDeepLink) ? (extra as DeepLinkWithData | undefined)?.data?.serverUrl : undefined;
    const isServerDeepLink = (launchType === Launch.DeepLink || launchType === Launch.AddServerFromDeepLink) && extra?.type === DeepLink.Server && Boolean(deepLinkServerUrl);

    const animatedStyles = useScreenTransitionAnimation(animated);

    useEffect(() => {
        let serverName: string | undefined = defaultDisplayName || managedConfig?.serverName || LocalConfig.DefaultServerName;
        let serverUrl: string | undefined = defaultServerUrl || managedConfig?.serverUrl || LocalConfig.DefaultServerUrl;
        let autoconnect = managedConfig?.allowOtherServers === 'false' || LocalConfig.AutoSelectServerUrl;
        let emmBlocked = false;

        if (launchType === Launch.DeepLink || launchType === Launch.AddServerFromDeepLink) {
            if (managedConfig?.serverUrl) {
                const matchesManagedServer = Boolean(
                    deepLinkServerUrl &&
                    normalizeServerUrlForCompare(managedConfig.serverUrl) === normalizeServerUrlForCompare(deepLinkServerUrl),
                );
                if (!matchesManagedServer || launchError) {
                    autoconnect = false;
                    emmBlocked = true;
                    const deniedKey = deepLinkServerUrl ? normalizeServerUrlForCompare(deepLinkServerUrl) : '__launch_error__';
                    if (lastEmmDeniedUrlRef.current !== deniedKey) {
                        lastEmmDeniedUrlRef.current = deniedKey;
                        Alert.alert('', intl.formatMessage({
                            id: 'mobile.server_url.deeplink.emm.denied',
                            defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
                        }));
                    }
                } else {
                    serverUrl = managedConfig.serverUrl;
                    autoconnect = managedConfig.allowOtherServers === 'false' || isServerDeepLink;
                }
            } else {
                autoconnect = true;
                serverUrl = deepLinkServerUrl;
            }
        } else if (launchType === Launch.AddServer) {
            serverName = defaultDisplayName;
            serverUrl = defaultServerUrl;
        }

        if (serverUrl) {
            // If a server Url is set by the managed or local configuration, use it.
            setUrl(serverUrl);
            setUrlError(undefined);
            setPreauthSecretError(undefined);
        }

        if (serverName) {
            setDisplayName(serverName);
        }

        const canAutoConnect = Boolean(
            !emmBlocked &&
            serverUrl &&
            autoconnect &&
            (serverName || isServerDeepLink) &&
            !DatabaseManager.searchUrl(serverUrl),
        );

        if (canAutoConnect && serverUrl) {
            const autoConnectKey = normalizeServerUrlForCompare(serverUrl);
            if (lastAutoConnectUrlRef.current !== autoConnectKey) {
                lastAutoConnectUrlRef.current = autoConnectKey;
                handleConnect(serverUrl, {
                    displayName: serverName || undefined,
                    autoDeriveDisplayName: isServerDeepLink && !serverName,
                });
            }
        }

        // We only want to handle connect when a smaller set of variables change
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [managedConfig?.allowOtherServers, managedConfig?.serverUrl, managedConfig?.serverName, defaultServerUrl, deepLinkServerUrl, launchType, launchError, isServerDeepLink]);

    useEffect(() => {
        if (url && (displayName || isServerDeepLink) && !urlError && !preauthSecretError) {
            setButtonDisabled(false);
        } else {
            setButtonDisabled(true);
        }
    }, [url, displayName, isServerDeepLink, urlError, preauthSecretError]);

    useEffect(() => {
        const unsubscribe = navigation.addListener('beforeRemove', (e) => {
            if (e.data.action.type === 'POP' || e.data.action.type === 'GO_BACK') {
                if (url) {
                    NetworkManager.invalidateClient(url);
                }
            }
        });

        return unsubscribe;
    }, [navigation, url]);

    useDidMount(() => {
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
            backHandler.remove();
            clearTimeout(registerTimeout);
            cancelPing?.();
        };
    });

    const displayLogin = (serverUrl: string, config: ClientConfig, license: ClientLicense, resolvedDisplayName?: string) => {
        const {enabledSSOs, hasLoginForm, ssoOptions} = loginOptions(config, license);
        const {screen, ssoType} = getLoginScreen(enabledSSOs, hasLoginForm);
        const serverDisplayName = resolvedDisplayName || displayName;
        const trimmedSecret = preauthSecret.trim();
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

        if (connecting && cancelPing) {
            cancelPing();
            if (!isProgrammaticConnect) {
                return;
            }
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

        const effectiveDisplayName = options?.displayName ?? displayName;
        const autoDeriveDisplayName = Boolean(options?.autoDeriveDisplayName || (!effectiveDisplayName.trim() && isServerDeepLink));

        if (!autoDeriveDisplayName) {
            const server = await getServerByDisplayName(effectiveDisplayName);
            const credentials = await getServerCredentials(serverUrl);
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
        });
    };

    const handleDisplayNameTextChanged = useCallback((text: string) => {
        setDisplayName(text);
        setDisplayNameError(undefined);
    }, []);

    const handleUrlTextChanged = useCallback((text: string) => {
        setUrlError(undefined);
        setUrl(text);
    }, []);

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
        const testUrl = sanitizeUrl(serverUrl ?? url);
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
    const retryWithBaseUrl = (currentUrl: string, connectOptions?: ConnectOptions) => {
        if (urlParse(currentUrl).pathname === '/') {
            return false;
        }
        pingServer(currentUrl.substring(0, currentUrl.lastIndexOf('/')), true, connectOptions);
        return true;
    };

    const pingServer = async (pingUrl: string, retryWithHttp = true, connectOptions?: ConnectOptions) => {
        let canceled = false;
        setConnecting(true);
        cancelPing = () => {
            canceled = true;
            setConnecting(false);
            cancelPing = undefined;
        };

        const headRequest = await getServerUrlAfterRedirect(pingUrl, !retryWithHttp, preauthSecret.trim() || undefined);
        if (canceled) {
            return;
        }

        if (!headRequest.url) {
            cancelPing();
            if (retryWithHttp) {
                const nurl = pingUrl.replace('https:', 'http:');
                pingServer(nurl, false, connectOptions);
            } else {
                setUrlError(getErrorMessage(headRequest.error, intl));
                setButtonDisabled(true);
                setConnecting(false);
            }
            return;
        }

        if (
            managedConfig?.allowOtherServers === 'false' &&
            managedConfig?.serverUrl &&
            normalizeServerUrlForCompare(headRequest.url) !== normalizeServerUrlForCompare(managedConfig.serverUrl)
        ) {
            setUrlError(intl.formatMessage({
                id: 'mobile.server_url.deeplink.emm.denied',
                defaultMessage: 'This app is controlled by an EMM and the DeepLink server url does not match the EMM allowed server',
            }));
            setButtonDisabled(true);
            setConnecting(false);
            return;
        }

        const result = await doPing(
            headRequest.url,
            true, // verifyPushProxy
            managedConfig?.timeout ? parseInt(managedConfig?.timeout, 10) : undefined, // timeoutInterval
            preauthSecret.trim() || undefined, // preauthSecret
        );

        if (canceled) {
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
        if (canceled) {
            return;
        }

        if (data.error) {
            if (retryWithBaseUrl(headRequest.url, connectOptions)) {
                return;
            }
            setButtonDisabled(true);
            setUrlError(getErrorMessage(data.error, intl));
            setConnecting(false);
            return;
        }

        if (!data.config?.DiagnosticId) {
            if (retryWithBaseUrl(headRequest.url, connectOptions)) {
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
            if (canceled || isJailbroken) {
                setConnecting(false);
                return;
            }
        }

        if (data.config.MobileEnableBiometrics === 'true') {
            const biometricsResult = await SecurityManager.authenticateWithBiometrics(headRequest.url, data.config.SiteName);
            if (canceled || !biometricsResult) {
                setConnecting(false);
                return;
            }
        }

        const server = await getServerByIdentifier(data.config.DiagnosticId);
        const credentials = await getServerCredentials(headRequest.url);
        if (canceled) {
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
        if (canceled) {
            return;
        }

        setConnecting(false);
        displayLogin(headRequest.url, data.config!, data.license!, resolvedDisplayName);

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
                        theme={theme}
                    />
                    <ServerForm
                        autoFocus={additionalServer}
                        buttonDisabled={buttonDisabled}
                        connecting={connecting}
                        displayName={displayName}
                        displayNameError={displayNameError}
                        disableServerUrl={disableServerUrl}
                        handleConnect={handleConnect}
                        handleDisplayNameTextChanged={handleDisplayNameTextChanged}
                        handlePreauthSecretTextChanged={handlePreauthSecretTextChanged}
                        handleUrlTextChanged={handleUrlTextChanged}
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
        </View>
    );
};

export default Server;
