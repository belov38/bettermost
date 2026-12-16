// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {CameraView, useCameraPermissions, type BarcodeScanningResult, type BarcodeSettings} from 'expo-camera';
import {useNavigation} from 'expo-router';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {AppState, Linking, Platform, Pressable, StatusBar, StyleSheet, Text, View} from 'react-native';
import {SafeAreaView, useSafeAreaInsets} from 'react-native-safe-area-context';

import Button from '@components/button';
import CompassIcon from '@components/compass_icon';
import Loading from '@components/loading';
import {useThemeByAppearanceWithDefault} from '@context/theme';
import {golosFonts, golosTypography} from '@utils/golos_typography';
import {parseServerQrPayload, type ScannedQrResult} from '@utils/server/qr_scanner';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

export type ValidScannedQrResult = Exclude<ScannedQrResult, {type: 'invalid'}>;

export type ScanServerQrProps = {
    onClose: () => void;
    onScanned: (result: ValidScannedQrResult) => void;
    theme?: Theme;
};

export const INVALID_QR_COOLDOWN_MS = 2500;

const VIEWFINDER_SIZE = 256;
const CORNER_SIZE = 28;
const CORNER_BORDER_WIDTH = 4;
const BARCODE_SCANNER_SETTINGS: BarcodeSettings = {
    barcodeTypes: ['qr'],
};

const messages = defineMessages({
    title: {
        id: 'scan_server_qr.title',
        defaultMessage: 'Scan QR code',
    },
    close: {
        id: 'scan_server_qr.close',
        defaultMessage: 'Close QR scanner',
    },
    torchOn: {
        id: 'scan_server_qr.torch.on',
        defaultMessage: 'Turn on flashlight',
    },
    torchOff: {
        id: 'scan_server_qr.torch.off',
        defaultMessage: 'Turn off flashlight',
    },
    instruction: {
        id: 'scan_server_qr.instruction',
        defaultMessage: 'Scan your private sign-in code on your own computer. Never share it.',
    },
    addressHint: {
        id: 'scan_server_qr.address_hint',
        defaultMessage: 'A server QR code only fills in the address. You’ll still need to sign in.',
    },
    invalidQr: {
        id: 'scan_server_qr.invalid_qr',
        defaultMessage: 'This QR code isn\'t a valid Bettermost server or sign-in code.',
    },
    invalidQrRetry: {
        id: 'scan_server_qr.invalid_qr.retry',
        defaultMessage: 'Tap to scan again',
    },
    permissionTitle: {
        id: 'scan_server_qr.permission.title',
        defaultMessage: 'Camera access needed',
    },
    permissionDescription: {
        id: 'scan_server_qr.permission.description',
        defaultMessage: 'Allow Bettermost to access your camera so you can scan a server or sign-in QR code.',
    },
    permissionAllow: {
        id: 'scan_server_qr.permission.allow',
        defaultMessage: 'Allow camera access',
    },
    permissionDeniedTitle: {
        id: 'scan_server_qr.permission.denied_title',
        defaultMessage: 'Camera access denied',
    },
    permissionDeniedDescription: {
        id: 'scan_server_qr.permission.denied_description',
        defaultMessage: 'Camera access is turned off for Bettermost. Open your device settings to enable camera access and scan a QR code.',
    },
    openSettings: {
        id: 'scan_server_qr.permission.open_settings',
        defaultMessage: 'Open Settings',
    },
    cameraErrorTitle: {
        id: 'scan_server_qr.camera_error.title',
        defaultMessage: 'Camera unavailable',
    },
    cameraErrorDescription: {
        id: 'scan_server_qr.camera_error.description',
        defaultMessage: 'The camera couldn\'t be started on this device. Close the scanner and enter the server URL manually.',
    },
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        flex: 1,
        backgroundColor: '#000000',
    },
    permissionContainer: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
    },
    topBar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        zIndex: 2,
    },
    headerButton: {
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(0, 0, 0, 0.48)',
    },
    headerButtonLight: {
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    headerButtonActive: {
        backgroundColor: '#FFFFFF',
    },
    headerButtonPlaceholder: {
        width: 44,
        height: 44,
    },
    headerTitle: {
        color: '#FFFFFF',
        textAlign: 'center',
        flex: 1,
        marginHorizontal: 8,
        ...golosTypography('Heading', 300, 'SemiBold'),
    },
    headerTitleLight: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        flex: 1,
        marginHorizontal: 8,
        ...golosTypography('Heading', 300, 'SemiBold'),
    },
    overlay: {
        ...StyleSheet.absoluteFillObject,
        justifyContent: 'space-between',
    },
    statusBar: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        backgroundColor: theme.centerChannelBg,
    },
    scrimContainer: {
        ...StyleSheet.absoluteFillObject,
    },
    scrimRow: {
        flexDirection: 'row',
    },
    scrimFlex: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.56)',
    },
    viewfinder: {
        width: VIEWFINDER_SIZE,
        height: VIEWFINDER_SIZE,
        position: 'relative',
    },
    corner: {
        position: 'absolute',
        width: CORNER_SIZE,
        height: CORNER_SIZE,
        borderColor: '#FFFFFF',
    },
    cornerTopLeft: {
        top: 0,
        left: 0,
        borderTopWidth: CORNER_BORDER_WIDTH,
        borderLeftWidth: CORNER_BORDER_WIDTH,
        borderTopLeftRadius: 12,
    },
    cornerTopRight: {
        top: 0,
        right: 0,
        borderTopWidth: CORNER_BORDER_WIDTH,
        borderRightWidth: CORNER_BORDER_WIDTH,
        borderTopRightRadius: 12,
    },
    cornerBottomLeft: {
        bottom: 0,
        left: 0,
        borderBottomWidth: CORNER_BORDER_WIDTH,
        borderLeftWidth: CORNER_BORDER_WIDTH,
        borderBottomLeftRadius: 12,
    },
    cornerBottomRight: {
        bottom: 0,
        right: 0,
        borderBottomWidth: CORNER_BORDER_WIDTH,
        borderRightWidth: CORNER_BORDER_WIDTH,
        borderBottomRightRadius: 12,
    },
    bottomContent: {
        paddingHorizontal: 24,
        paddingBottom: 24,
        alignItems: 'center',
        gap: 8,
        zIndex: 2,
    },
    instruction: {
        color: '#FFFFFF',
        textAlign: 'center',
        maxWidth: 320,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    addressHint: {
        color: '#FFFFFF',
        textAlign: 'center',
        maxWidth: 340,
        ...golosTypography('Body', 75),
    },
    errorBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        backgroundColor: 'rgba(210, 75, 78, 0.94)',
        borderRadius: 12,
        paddingHorizontal: 16,
        paddingVertical: 12,
        maxWidth: 340,
        width: '100%',
    },
    errorTextContainer: {
        flex: 1,
    },
    errorText: {
        color: '#FFFFFF',
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    errorRetryText: {
        color: 'rgba(255, 255, 255, 0.88)',
        marginTop: 2,
        ...golosTypography('Body', 75, 'Regular'),
    },
    centerState: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
    },
    stateIconWrapper: {
        width: 72,
        height: 72,
        borderRadius: 36,
        backgroundColor: changeOpacity(theme.buttonBg, 0.12),
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 20,
    },
    stateTitle: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...golosTypography('Heading', 400, 'SemiBold'),
    },
    stateDescription: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        textAlign: 'center',
        marginTop: 8,
        maxWidth: 320,
        ...golosTypography('Body', 100, 'Regular'),
    },
    stateAction: {
        marginTop: 24,
        width: '100%',
        maxWidth: 280,
    },
}));

const ScanServerQr = ({onClose, onScanned, theme: themeProp}: ScanServerQrProps) => {
    const intl = useIntl();
    const navigation = useNavigation();
    const theme = useThemeByAppearanceWithDefault(themeProp);
    const insets = useSafeAreaInsets();
    const styles = getStyleSheet(theme);
    const [permission, requestPermission, getPermission] = useCameraPermissions();

    const [torchEnabled, setTorchEnabled] = useState(false);
    const [isAppActive, setIsAppActive] = useState(AppState.currentState === 'active');
    const [isFocused, setIsFocused] = useState(() => (typeof navigation?.isFocused === 'function' ? navigation.isFocused() : true));
    const [invalidError, setInvalidError] = useState<string | undefined>();
    const [scanLocked, setScanLocked] = useState(false);
    const [cameraMountError, setCameraMountError] = useState(false);
    const [requestingPermission, setRequestingPermission] = useState(false);

    const isCameraActive = isAppActive && isFocused;
    const isCameraActiveRef = useRef(isCameraActive);
    isCameraActiveRef.current = isCameraActive;

    const scanLockRef = useRef(false);
    const hasAutoRequestedRef = useRef(false);
    const mountedRef = useRef(true);
    const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearCooldownTimer = useCallback(() => {
        if (cooldownTimerRef.current) {
            clearTimeout(cooldownTimerRef.current);
            cooldownTimerRef.current = null;
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            scanLockRef.current = false;
            clearCooldownTimer();
        };
    }, [clearCooldownTimer]);

    const handleAppStateChange = useCallback((nextState: string) => {
        const active = nextState === 'active';
        setIsAppActive(active);
        if (!active) {
            setTorchEnabled(false);
        } else if (!permission?.granted && typeof getPermission === 'function') {
            getPermission().catch(() => undefined);
        }
    }, [getPermission, permission?.granted]);

    useEffect(() => {
        const subscription = AppState.addEventListener('change', handleAppStateChange);

        return () => {
            subscription.remove();
        };
    }, [handleAppStateChange]);

    useEffect(() => {
        if (!navigation?.addListener) {
            return undefined;
        }
        const unsubscribeFocus = navigation.addListener('focus', () => {
            setIsFocused(true);
        });
        const unsubscribeBlur = navigation.addListener('blur', () => {
            setIsFocused(false);
            setTorchEnabled(false);
        });

        return () => {
            unsubscribeFocus();
            unsubscribeBlur();
        };
    }, [navigation]);

    const handleRequestPermission = useCallback(async () => {
        if (requestingPermission) {
            return;
        }
        setRequestingPermission(true);
        try {
            await requestPermission();
        } finally {
            if (mountedRef.current) {
                setRequestingPermission(false);
            }
        }
    }, [requestPermission, requestingPermission]);

    useEffect(() => {
        if (permission && !permission.granted && permission.status === 'undetermined' && !hasAutoRequestedRef.current) {
            hasAutoRequestedRef.current = true;
            handleRequestPermission();
        }
    }, [handleRequestPermission, permission]);

    const handleResetInvalidScan = useCallback(() => {
        clearCooldownTimer();
        scanLockRef.current = false;
        setScanLocked(false);
        setInvalidError(undefined);
    }, [clearCooldownTimer]);

    const handleBarcodeScanned = useCallback((result: BarcodeScanningResult) => {
        if (scanLockRef.current || !isCameraActiveRef.current) {
            return;
        }

        scanLockRef.current = true;
        setScanLocked(true);

        const parsed = parseServerQrPayload(result?.data ?? '');
        if (parsed.type === 'invalid') {
            setInvalidError(intl.formatMessage(messages.invalidQr));
            clearCooldownTimer();
            cooldownTimerRef.current = setTimeout(() => {
                if (!mountedRef.current) {
                    return;
                }
                scanLockRef.current = false;
                setScanLocked(false);
                setInvalidError(undefined);
                cooldownTimerRef.current = null;
            }, INVALID_QR_COOLDOWN_MS);
            return;
        }

        clearCooldownTimer();
        setInvalidError(undefined);
        setTorchEnabled(false);
        onScanned(parsed);
    }, [clearCooldownTimer, intl, onScanned]);

    const handleToggleTorch = useCallback(() => {
        setTorchEnabled((prev) => !prev);
    }, []);

    const handleOpenSettings = useCallback(() => {
        Linking.openSettings().catch(() => undefined);
    }, []);

    const handleCameraMountError = useCallback(() => {
        setTorchEnabled(false);
        setCameraMountError(true);
    }, []);

    const handleClose = useCallback(() => {
        clearCooldownTimer();
        setTorchEnabled(false);
        onClose();
    }, [clearCooldownTimer, onClose]);

    const renderNonCameraHeader = () => (
        <View style={styles.topBar}>
            <Pressable
                accessible={true}
                accessibilityLabel={intl.formatMessage(messages.close)}
                accessibilityRole='button'
                onPress={handleClose}
                style={styles.headerButtonLight}
                testID='scan_server_qr.close.button'
            >
                <CompassIcon
                    color={theme.centerChannelColor}
                    name='close'
                    size={24}
                />
            </Pressable>
            <Text
                numberOfLines={1}
                style={styles.headerTitleLight}
            >
                {intl.formatMessage(messages.title)}
            </Text>
            <View style={styles.headerButtonPlaceholder}/>
        </View>
    );

    if (!permission) {
        return (
            <SafeAreaView
                style={styles.permissionContainer}
                testID='scan_server_qr.screen'
            >
                {renderNonCameraHeader()}
                <View
                    style={styles.centerState}
                    testID='scan_server_qr.loading'
                >
                    <Loading
                        color={theme.buttonBg}
                        size='large'
                    />
                </View>
            </SafeAreaView>
        );
    }

    if (!permission.granted) {
        const isPermanentlyDenied = !permission.canAskAgain;

        return (
            <SafeAreaView
                style={styles.permissionContainer}
                testID='scan_server_qr.screen'
            >
                {renderNonCameraHeader()}
                <View
                    style={styles.centerState}
                    testID={isPermanentlyDenied ? 'scan_server_qr.permission_denied' : 'scan_server_qr.permission_prompt'}
                >
                    <View style={styles.stateIconWrapper}>
                        <CompassIcon
                            color={theme.buttonBg}
                            name='camera-outline'
                            size={36}
                        />
                    </View>
                    <Text style={styles.stateTitle}>
                        {intl.formatMessage(isPermanentlyDenied ? messages.permissionDeniedTitle : messages.permissionTitle)}
                    </Text>
                    <Text style={styles.stateDescription}>
                        {intl.formatMessage(isPermanentlyDenied ? messages.permissionDeniedDescription : messages.permissionDescription)}
                    </Text>
                    <View style={styles.stateAction}>
                        {isPermanentlyDenied ? (
                            <Button
                                textStyle={golosFonts.semiBold}
                                onPress={handleOpenSettings}
                                size='lg'
                                testID='scan_server_qr.open_settings.button'
                                text={intl.formatMessage(messages.openSettings)}
                                theme={theme}
                            />
                        ) : (
                            <Button
                                textStyle={golosFonts.semiBold}
                                disabled={requestingPermission}
                                onPress={handleRequestPermission}
                                showLoader={requestingPermission}
                                size='lg'
                                testID='scan_server_qr.allow_permission.button'
                                text={intl.formatMessage(messages.permissionAllow)}
                                theme={theme}
                            />
                        )}
                    </View>
                </View>
            </SafeAreaView>
        );
    }

    if (cameraMountError) {
        return (
            <SafeAreaView
                style={styles.permissionContainer}
                testID='scan_server_qr.screen'
            >
                {renderNonCameraHeader()}
                <View
                    style={styles.centerState}
                    testID='scan_server_qr.camera_error'
                >
                    <View style={styles.stateIconWrapper}>
                        <CompassIcon
                            color={theme.errorTextColor}
                            name='alert-circle-outline'
                            size={36}
                        />
                    </View>
                    <Text style={styles.stateTitle}>
                        {intl.formatMessage(messages.cameraErrorTitle)}
                    </Text>
                    <Text style={styles.stateDescription}>
                        {intl.formatMessage(messages.cameraErrorDescription)}
                    </Text>
                </View>
            </SafeAreaView>
        );
    }

    return (
        <View
            style={styles.container}
            testID='scan_server_qr.screen'
        >
            {Platform.OS === 'ios' && isCameraActive && <StatusBar barStyle='light-content'/>}
            {isCameraActive && (
                <CameraView
                    active={isCameraActive && !scanLocked}
                    barcodeScannerSettings={BARCODE_SCANNER_SETTINGS}
                    enableTorch={torchEnabled}
                    facing='back'
                    onBarcodeScanned={scanLocked ? undefined : handleBarcodeScanned}
                    onMountError={handleCameraMountError}
                    style={StyleSheet.absoluteFill}
                    testID='scan_server_qr.camera'
                />
            )}

            <View
                pointerEvents='none'
                style={styles.scrimContainer}
            >
                <View style={styles.scrimFlex}/>
                <View style={styles.scrimRow}>
                    <View style={styles.scrimFlex}/>
                    <View
                        style={styles.viewfinder}
                        testID='scan_server_qr.viewfinder'
                    >
                        <View style={[styles.corner, styles.cornerTopLeft]}/>
                        <View style={[styles.corner, styles.cornerTopRight]}/>
                        <View style={[styles.corner, styles.cornerBottomLeft]}/>
                        <View style={[styles.corner, styles.cornerBottomRight]}/>
                    </View>
                    <View style={styles.scrimFlex}/>
                </View>
                <View style={styles.scrimFlex}/>
            </View>

            {Platform.OS === 'android' && (
                <View
                    pointerEvents='none'
                    style={[styles.statusBar, {height: insets.top}]}
                />
            )}
            <SafeAreaView
                style={styles.overlay}
                edges={['top', 'bottom', 'left', 'right']}
            >
                <View style={styles.topBar}>
                    <Pressable
                        accessible={true}
                        accessibilityLabel={intl.formatMessage(messages.close)}
                        accessibilityRole='button'
                        onPress={handleClose}
                        style={styles.headerButton}
                        testID='scan_server_qr.close.button'
                    >
                        <CompassIcon
                            color='#FFFFFF'
                            name='close'
                            size={24}
                        />
                    </Pressable>

                    <Text
                        numberOfLines={1}
                        style={styles.headerTitle}
                    >
                        {intl.formatMessage(messages.title)}
                    </Text>

                    <Pressable
                        accessible={true}
                        accessibilityLabel={intl.formatMessage(torchEnabled ? messages.torchOff : messages.torchOn)}
                        accessibilityRole='button'
                        accessibilityState={{selected: torchEnabled}}
                        onPress={handleToggleTorch}
                        style={[styles.headerButton, torchEnabled && styles.headerButtonActive]}
                        testID='scan_server_qr.torch.button'
                    >
                        <CompassIcon
                            color={torchEnabled ? '#000000' : '#FFFFFF'}
                            name='lightning-bolt-outline'
                            size={24}
                        />
                    </Pressable>
                </View>

                <View style={styles.bottomContent}>
                    {invalidError ? (
                        <Pressable
                            accessible={true}
                            accessibilityLabel={`${invalidError} ${intl.formatMessage(messages.invalidQrRetry)}`}
                            accessibilityLiveRegion='polite'
                            accessibilityRole='button'
                            onPress={handleResetInvalidScan}
                            style={styles.errorBanner}
                            testID='scan_server_qr.error_banner'
                        >
                            <CompassIcon
                                color='#FFFFFF'
                                name='alert-circle-outline'
                                size={22}
                            />
                            <View style={styles.errorTextContainer}>
                                <Text style={styles.errorText}>
                                    {invalidError}
                                </Text>
                                <Text style={styles.errorRetryText}>
                                    {intl.formatMessage(messages.invalidQrRetry)}
                                </Text>
                            </View>
                        </Pressable>
                    ) : null}

                    <Text
                        style={styles.instruction}
                        testID='scan_server_qr.instruction'
                    >
                        {intl.formatMessage(messages.instruction)}
                    </Text>
                    {!invalidError && (
                        <Text
                            style={styles.addressHint}
                            testID='scan_server_qr.address_hint'
                        >
                            {intl.formatMessage(messages.addressHint)}
                        </Text>
                    )}
                </View>
            </SafeAreaView>
        </View>
    );
};

export default ScanServerQr;
