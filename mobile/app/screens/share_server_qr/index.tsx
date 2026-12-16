// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import Clipboard from '@react-native-clipboard/clipboard';
import {Image, type ImageSource} from 'expo-image';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Platform, Pressable, ScrollView, Text, View} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import Share, {type ShareOptions} from 'react-native-share';

import * as ClientConstants from '@client/rest/constants';
import Button from '@components/button';
import CompassIcon from '@components/compass_icon';
import Loading from '@components/loading';
import {Screens} from '@constants';
import {SNACK_BAR_TYPE} from '@constants/snack_bar';
import {useTheme} from '@context/theme';
import DatabaseManager from '@database/manager';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {usePreventDoubleTap} from '@hooks/utils';
import NetworkManager from '@managers/network_manager';
import {getConfigValue} from '@queries/servers/system';
import {navigateBack} from '@screens/navigation';
import {showSnackBar} from '@utils/snack_bar';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';
import {isSecureUrl, removeProtocol, stripTrailingSlashes} from '@utils/url';

export type ShareServerQrMode = 'landing' | 'app';

export type ShareServerQrProps = {
    displayName: string;
    serverUrl: string;
    theme?: Theme;
};

const QR_SIZE = 240;

const messages = defineMessages({
    title: {
        id: 'share_server_qr.title',
        defaultMessage: 'Share server QR',
    },
    subtitle: {
        id: 'share_server_qr.subtitle',
        defaultMessage: 'This code only shares the server address. Each person signs in with their own account.',
    },
    modeLanding: {
        id: 'share_server_qr.mode.landing',
        defaultMessage: 'Universal link',
    },
    modeApp: {
        id: 'share_server_qr.mode.app',
        defaultMessage: 'App link',
    },
    qrAccessibilityLabel: {
        id: 'share_server_qr.qr_accessibility_label',
        defaultMessage: 'QR code to connect to {displayName}',
    },
    errorTitle: {
        id: 'share_server_qr.error.title',
        defaultMessage: 'QR code unavailable',
    },
    errorDescription: {
        id: 'share_server_qr.error.description',
        defaultMessage: 'This server doesn\'t support server QR codes yet or couldn\'t be reached. You can still copy or share the server link below.',
    },
    retry: {
        id: 'share_server_qr.retry',
        defaultMessage: 'Try again',
    },
    shareLink: {
        id: 'share_server_qr.share_link',
        defaultMessage: 'Share link',
    },
    copyUrl: {
        id: 'share_server_qr.copy_url',
        defaultMessage: 'Copy server URL',
    },
    shareTitle: {
        id: 'share_server_qr.share_title',
        defaultMessage: 'Join {displayName}',
    },
    shareMessage: {
        id: 'share_server_qr.share_message',
        defaultMessage: 'Connect to {displayName} on Bettermost:',
    },
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    safeArea: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
    },
    scrollContainer: {
        alignItems: 'center',
        flexGrow: 1,
        paddingHorizontal: 24,
        paddingVertical: 24,
    },
    header: {
        alignItems: 'center',
        marginBottom: 20,
        maxWidth: 420,
        width: '100%',
    },
    displayName: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...typography('Heading', 500, 'SemiBold'),
    },
    serverUrl: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        marginTop: 4,
        textAlign: 'center',
        ...typography('Body', 100, 'Regular'),
    },
    subtitle: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        marginTop: 10,
        textAlign: 'center',
        ...typography('Body', 100, 'Regular'),
    },
    modeToggle: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderRadius: 10,
        flexDirection: 'row',
        marginBottom: 20,
        maxWidth: 320,
        padding: 4,
        width: '100%',
    },
    modeButton: {
        alignItems: 'center',
        borderRadius: 8,
        flex: 1,
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    modeButtonActive: {
        backgroundColor: theme.centerChannelBg,
        shadowColor: '#000000',
        shadowOffset: {width: 0, height: 1},
        shadowOpacity: 0.12,
        shadowRadius: 2,
        elevation: 2,
    },
    modeButtonText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 100, 'SemiBold'),
    },
    modeButtonTextActive: {
        color: theme.centerChannelColor,
    },
    qrCard: {
        alignItems: 'center',
        backgroundColor: '#FFFFFF',
        borderColor: changeOpacity(theme.centerChannelColor, 0.12),
        borderRadius: 16,
        borderWidth: 1,
        justifyContent: 'center',
        padding: 20,
        shadowColor: '#000000',
        shadowOffset: {width: 0, height: 2},
        shadowOpacity: 0.08,
        shadowRadius: 8,
        elevation: 3,
    },
    qrImageWrapper: {
        alignItems: 'center',
        height: QR_SIZE,
        justifyContent: 'center',
        width: QR_SIZE,
    },
    qrImage: {
        height: QR_SIZE,
        width: QR_SIZE,
    },
    loadingOverlay: {
        alignItems: 'center',
        backgroundColor: '#FFFFFF',
        bottom: 0,
        justifyContent: 'center',
        left: 0,
        position: 'absolute',
        right: 0,
        top: 0,
    },
    errorCard: {
        alignItems: 'center',
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.04),
        borderColor: changeOpacity(theme.centerChannelColor, 0.12),
        borderRadius: 16,
        borderWidth: 1,
        maxWidth: 320,
        paddingHorizontal: 24,
        paddingVertical: 28,
        width: '100%',
    },
    errorTitle: {
        color: theme.centerChannelColor,
        marginTop: 12,
        textAlign: 'center',
        ...typography('Heading', 300, 'SemiBold'),
    },
    errorDescription: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        marginTop: 8,
        textAlign: 'center',
        ...typography('Body', 100, 'Regular'),
    },
    retryContainer: {
        marginTop: 16,
    },
    encodedLink: {
        color: changeOpacity(theme.centerChannelColor, 0.56),
        marginTop: 14,
        maxWidth: 320,
        textAlign: 'center',
        ...typography('Body', 75, 'Regular'),
    },
    actions: {
        gap: 12,
        marginTop: 24,
        maxWidth: 320,
        width: '100%',
    },
}));

export function buildServerQrUrl(serverUrl: string, mode: ShareServerQrMode): string {
    const baseUrl = stripTrailingSlashes(serverUrl);
    return `${baseUrl}/api/v4/server_qr?mode=${mode}&format=png`;
}

export function buildServerShareLink(serverUrl: string, mode: ShareServerQrMode): string {
    const baseUrl = stripTrailingSlashes(serverUrl);
    if (mode === 'app') {
        return `bettermost://${removeProtocol(baseUrl)}`;
    }
    return `${baseUrl}/landing`;
}

const ShareServerQr = ({displayName, serverUrl, theme: themeProp}: ShareServerQrProps) => {
    const intl = useIntl();
    const contextTheme = useTheme();
    const theme = themeProp || contextTheme;
    const managedConfig = useManagedConfig<ManagedConfig>();
    const styles = getStyleSheet(theme);

    const [mode, setMode] = useState<ShareServerQrMode>('landing');
    const [loading, setLoading] = useState(true);
    const [hasError, setHasError] = useState(false);
    const [retryCount, setRetryCount] = useState(0);
    const [siteUrl, setSiteUrl] = useState<string | undefined>();

    const normalizedServerUrl = useMemo(() => stripTrailingSlashes(serverUrl), [serverUrl]);

    useEffect(() => {
        let cancelled = false;
        setSiteUrl(undefined);

        const loadSiteUrl = async () => {
            try {
                const {database} = DatabaseManager.getServerDatabaseAndOperator(normalizedServerUrl);
                const configuredSiteUrl = await getConfigValue(database, 'SiteURL');
                if (!cancelled && configuredSiteUrl?.trim()) {
                    setSiteUrl(stripTrailingSlashes(configuredSiteUrl.trim()));
                }
            } catch {
                // Server DB may not be loaded (e.g. logged-out server); fall back to serverUrl.
            }
        };

        loadSiteUrl();
        return () => {
            cancelled = true;
        };
    }, [normalizedServerUrl]);

    const canonicalServerUrl = useMemo(() => siteUrl || normalizedServerUrl, [normalizedServerUrl, siteUrl]);
    const displayUrl = useMemo(() => removeProtocol(canonicalServerUrl), [canonicalServerUrl]);
    const qrImageUrl = useMemo(() => buildServerQrUrl(normalizedServerUrl, mode), [normalizedServerUrl, mode]);
    const shareLink = useMemo(() => buildServerShareLink(canonicalServerUrl, mode), [canonicalServerUrl, mode]);
    const canCopy = managedConfig?.copyAndPasteProtection !== 'true';

    // Attach the optional pre-auth secret over HTTPS when configured for this server.
    // No JS Authorization header is added since /api/v4/server_qr is public (note that native
    // transport stacks like Android OkHttp may still apply host-level interceptors/cookies).
    const imageSource = useMemo<ImageSource>(() => {
        let headers: Record<string, string> | undefined;
        if (isSecureUrl(normalizedServerUrl)) {
            try {
                const client = NetworkManager.getClient(normalizedServerUrl);
                const requestHeaders = client.getRequestHeaders('GET');
                const preauthSecret = requestHeaders?.[ClientConstants.HEADER_X_MATTERMOST_PREAUTH_SECRET];
                if (preauthSecret) {
                    headers = {[ClientConstants.HEADER_X_MATTERMOST_PREAUTH_SECRET]: preauthSecret};
                }
            } catch {
                // Server client may not be initialized (e.g. logged-out server); public endpoint works without headers.
            }
        }
        return {
            uri: qrImageUrl,
            headers,
        };
    }, [normalizedServerUrl, qrImageUrl]);

    const close = useCallback(() => {
        navigateBack();
    }, []);

    useAndroidHardwareBackHandler(Screens.SHARE_SERVER_QR, close);

    const handleSelectMode = useCallback((nextMode: ShareServerQrMode) => {
        if (nextMode === mode) {
            return;
        }
        setMode(nextMode);
        setLoading(true);
        setHasError(false);
    }, [mode]);

    const handleImageLoad = useCallback(() => {
        setLoading(false);
        setHasError(false);
    }, []);

    const handleImageError = useCallback(() => {
        setLoading(false);
        setHasError(true);
    }, []);

    const handleRetry = useCallback(() => {
        setLoading(true);
        setHasError(false);
        setRetryCount((count) => count + 1);
    }, []);

    const handleShareLink = usePreventDoubleTap(useCallback(() => {
        const linkToShare = hasError ? canonicalServerUrl : shareLink;
        const title = intl.formatMessage(messages.shareTitle, {displayName});
        const message = intl.formatMessage(messages.shareMessage, {displayName});

        const iosItem: Record<string, {type: 'text' | 'url'; content: string}> = {
            default: {
                type: 'text',
                content: `${message} ${linkToShare}`,
            },
        };
        if (canCopy) {
            iosItem.copyToPasteBoard = {
                type: 'url',
                content: linkToShare,
            };
        }

        const options: ShareOptions = Platform.select({
            ios: {
                activityItemSources: [
                    {
                        placeholderItem: {
                            type: 'url',
                            content: linkToShare,
                        },
                        item: iosItem,
                        subject: {
                            default: title,
                        },
                    },
                ],
                ...(canCopy ? {} : {excludedActivityTypes: ['com.apple.UIKit.activity.CopyToPasteboard']}),
            },
            default: {
                title,
                subject: title,
                message,
                url: linkToShare,
                showAppsToView: true,
            },
        });

        Share.open(options).catch(() => {
            // User dismissed the share sheet
        });
    }, [canCopy, canonicalServerUrl, displayName, hasError, intl, shareLink]));

    const handleCopyServerUrl = useCallback(() => {
        Clipboard.setString(canonicalServerUrl);
        showSnackBar({
            barType: SNACK_BAR_TYPE.LINK_COPIED,
            sourceScreen: Screens.SHARE_SERVER_QR,
        });
    }, [canonicalServerUrl]);

    return (
        <SafeAreaView
            edges={['bottom', 'left', 'right']}
            style={styles.safeArea}
            testID='share_server_qr.screen'
        >
            <ScrollView
                bounces={false}
                contentContainerStyle={styles.scrollContainer}
                showsVerticalScrollIndicator={false}
            >
                <View style={styles.header}>
                    <Text
                        numberOfLines={2}
                        style={styles.displayName}
                        testID='share_server_qr.display_name'
                    >
                        {displayName}
                    </Text>
                    <Text
                        numberOfLines={1}
                        ellipsizeMode='middle'
                        style={styles.serverUrl}
                        testID='share_server_qr.server_url'
                    >
                        {displayUrl}
                    </Text>
                    <Text style={styles.subtitle}>
                        {intl.formatMessage(messages.subtitle)}
                    </Text>
                </View>

                <View
                    accessibilityRole='tablist'
                    style={styles.modeToggle}
                >
                    <Pressable
                        accessibilityRole='tab'
                        accessibilityState={{selected: mode === 'landing'}}
                        onPress={() => handleSelectMode('landing')}
                        style={[styles.modeButton, mode === 'landing' && styles.modeButtonActive]}
                        testID='share_server_qr.mode.landing'
                    >
                        <Text style={[styles.modeButtonText, mode === 'landing' && styles.modeButtonTextActive]}>
                            {intl.formatMessage(messages.modeLanding)}
                        </Text>
                    </Pressable>
                    <Pressable
                        accessibilityRole='tab'
                        accessibilityState={{selected: mode === 'app'}}
                        onPress={() => handleSelectMode('app')}
                        style={[styles.modeButton, mode === 'app' && styles.modeButtonActive]}
                        testID='share_server_qr.mode.app'
                    >
                        <Text style={[styles.modeButtonText, mode === 'app' && styles.modeButtonTextActive]}>
                            {intl.formatMessage(messages.modeApp)}
                        </Text>
                    </Pressable>
                </View>

                {hasError ? (
                    <View
                        style={styles.errorCard}
                        testID='share_server_qr.error'
                    >
                        <CompassIcon
                            color={changeOpacity(theme.centerChannelColor, 0.56)}
                            name='alert-circle-outline'
                            size={36}
                        />
                        <Text style={styles.errorTitle}>
                            {intl.formatMessage(messages.errorTitle)}
                        </Text>
                        <Text style={styles.errorDescription}>
                            {intl.formatMessage(messages.errorDescription)}
                        </Text>
                        <View style={styles.retryContainer}>
                            <Button
                                emphasis='secondary'
                                onPress={handleRetry}
                                size='m'
                                testID='share_server_qr.retry.button'
                                text={intl.formatMessage(messages.retry)}
                                theme={theme}
                            />
                        </View>
                    </View>
                ) : (
                    <>
                        <View
                            style={styles.qrCard}
                            testID='share_server_qr.card'
                        >
                            <View style={styles.qrImageWrapper}>
                                <Image
                                    key={`${qrImageUrl}-${retryCount}`}
                                    accessible={true}
                                    accessibilityLabel={intl.formatMessage(messages.qrAccessibilityLabel, {displayName})}
                                    accessibilityRole='image'
                                    cachePolicy='memory'
                                    contentFit='contain'
                                    onError={handleImageError}
                                    onLoad={handleImageLoad}
                                    source={imageSource}
                                    style={styles.qrImage}
                                    testID='share_server_qr.image'
                                />
                                {loading && (
                                    <View
                                        style={styles.loadingOverlay}
                                        testID='share_server_qr.loading'
                                    >
                                        <Loading
                                            color={theme.buttonBg}
                                            size='large'
                                        />
                                    </View>
                                )}
                            </View>
                        </View>
                        <Text
                            numberOfLines={1}
                            ellipsizeMode='middle'
                            style={styles.encodedLink}
                            testID='share_server_qr.encoded_link'
                        >
                            {shareLink}
                        </Text>
                    </>
                )}

                <View style={styles.actions}>
                    <Button
                        iconName='export-variant'
                        onPress={handleShareLink}
                        size='lg'
                        testID='share_server_qr.share_link.button'
                        text={intl.formatMessage(messages.shareLink)}
                        theme={theme}
                    />
                    {canCopy && (
                        <Button
                            emphasis='secondary'
                            iconName='content-copy'
                            onPress={handleCopyServerUrl}
                            size='lg'
                            testID='share_server_qr.copy_url.button'
                            text={intl.formatMessage(messages.copyUrl)}
                            theme={theme}
                        />
                    )}
                </View>
            </ScrollView>
        </SafeAreaView>
    );
};

export default ShareServerQr;
