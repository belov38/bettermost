// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useCameraPermissions, type PermissionResponse} from 'expo-camera';
import {router, useNavigation} from 'expo-router';
import React from 'react';
import {AppState, Linking, type AppStateStatus} from 'react-native';

import {DeepLink, Launch, Preferences} from '@constants';
import {getActiveServerUrl} from '@init/credentials';
import {determineRouteFromLaunchProps} from '@init/launch';
import {dismissBottomSheet, dismissToStackRoot, propsToParams} from '@screens/navigation';
import {NavigationStore} from '@store/navigation_store';
import {act, fireEvent, renderWithIntl, waitFor} from '@test/intl-test-helper';

import {completeMobileQrSignInNavigation} from './helpers';

import ScanServerQr, {INVALID_QR_COOLDOWN_MS} from './index';

jest.mock('@init/credentials', () => ({
    getActiveServerUrl: jest.fn(),
}));

jest.mock('@init/launch', () => ({
    determineRouteFromLaunchProps: jest.fn(),
}));

jest.mock('@screens/navigation', () => ({
    dismissBottomSheet: jest.fn().mockResolvedValue(undefined),
    dismissToStackRoot: jest.fn().mockResolvedValue(undefined),
    propsToParams: jest.requireActual('@screens/navigation').propsToParams,
}));

const makePermission = (overrides: Partial<PermissionResponse> = {}): PermissionResponse => ({
    granted: true,
    canAskAgain: true,
    status: 'granted' as PermissionResponse['status'],
    expires: 'never',
    ...overrides,
});

describe('ScanServerQr screen', () => {
    const validToken = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';
    let requestPermissionMock: jest.Mock;
    let getPermissionMock: jest.Mock;
    let appStateListener: ((state: AppStateStatus) => void) | undefined;

    beforeEach(() => {
        jest.clearAllMocks();
        appStateListener = undefined;
        requestPermissionMock = jest.fn().mockResolvedValue(makePermission());
        getPermissionMock = jest.fn().mockResolvedValue(makePermission());
        jest.mocked(useCameraPermissions).mockReturnValue([
            makePermission(),
            requestPermissionMock,
            getPermissionMock,
        ]);
        jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
            appStateListener = listener as (state: AppStateStatus) => void;
            return {remove: jest.fn()};
        });
        jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('renders loading state when permission has not resolved yet and allows closing', () => {
        const onClose = jest.fn();
        jest.mocked(useCameraPermissions).mockReturnValue([null, requestPermissionMock, getPermissionMock]);

        const {getByTestId, queryByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={onClose}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(getByTestId('scan_server_qr.loading')).toBeTruthy();
        expect(queryByTestId('scan_server_qr.camera')).toBeNull();

        fireEvent.press(getByTestId('scan_server_qr.close.button'));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('requests camera permission cleanly when status is undetermined', async () => {
        jest.mocked(useCameraPermissions).mockReturnValue([
            makePermission({
                granted: false,
                canAskAgain: true,
                status: 'undetermined' as PermissionResponse['status'],
            }),
            requestPermissionMock,
            getPermissionMock,
        ]);

        const {getByTestId, getByText} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(getByTestId('scan_server_qr.permission_prompt')).toBeTruthy();
        expect(getByText('Camera access needed')).toBeTruthy();

        await waitFor(() => {
            expect(requestPermissionMock).toHaveBeenCalledTimes(1);
        });
    });

    it('shows allow button when denied with canAskAgain=true and requests permission on tap', async () => {
        jest.mocked(useCameraPermissions).mockReturnValue([
            makePermission({
                granted: false,
                canAskAgain: true,
                status: 'denied' as PermissionResponse['status'],
            }),
            requestPermissionMock,
            getPermissionMock,
        ]);

        const {getByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(requestPermissionMock).not.toHaveBeenCalled();
        fireEvent.press(getByTestId('scan_server_qr.allow_permission.button'));

        await waitFor(() => {
            expect(requestPermissionMock).toHaveBeenCalledTimes(1);
        });
    });

    it('shows denied state with Open Settings and Close buttons when canAskAgain is false', () => {
        const onClose = jest.fn();
        jest.mocked(useCameraPermissions).mockReturnValue([
            makePermission({
                granted: false,
                canAskAgain: false,
                status: 'denied' as PermissionResponse['status'],
            }),
            requestPermissionMock,
            getPermissionMock,
        ]);

        const {getByTestId, getByText} = renderWithIntl(
            <ScanServerQr
                onClose={onClose}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        expect(getByTestId('scan_server_qr.permission_denied')).toBeTruthy();
        expect(getByText('Camera access denied')).toBeTruthy();
        expect(requestPermissionMock).not.toHaveBeenCalled();

        fireEvent.press(getByTestId('scan_server_qr.open_settings.button'));
        expect(Linking.openSettings).toHaveBeenCalledTimes(1);

        fireEvent.press(getByTestId('scan_server_qr.close.button'));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('renders live CameraView restricted to QR barcodes, viewfinder, accessible controls, and toggles torch', () => {
        const onClose = jest.fn();
        const {getByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={onClose}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        const camera = getByTestId('scan_server_qr.camera');
        expect(camera.props.facing).toBe('back');
        expect(camera.props.barcodeScannerSettings).toEqual({barcodeTypes: ['qr']});
        expect(camera.props.enableTorch).toBe(false);

        const closeButton = getByTestId('scan_server_qr.close.button');
        expect(closeButton.props.accessibilityRole).toBe('button');
        expect(closeButton.props.accessibilityLabel).toBe('Close QR scanner');

        const torchButton = getByTestId('scan_server_qr.torch.button');
        expect(torchButton.props.accessibilityRole).toBe('button');
        expect(torchButton.props.accessibilityLabel).toBe('Turn on flashlight');
        expect(torchButton.props.accessibilityState).toEqual({selected: false});

        fireEvent.press(torchButton);
        expect(getByTestId('scan_server_qr.camera').props.enableTorch).toBe(true);
        expect(getByTestId('scan_server_qr.torch.button').props.accessibilityLabel).toBe('Turn off flashlight');
        expect(getByTestId('scan_server_qr.torch.button').props.accessibilityState).toEqual({selected: true});

        fireEvent.press(getByTestId('scan_server_qr.torch.button'));
        expect(getByTestId('scan_server_qr.camera').props.enableTorch).toBe(false);

        fireEvent.press(closeButton);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('unmounts CameraView and disables torch when app backgrounds, then remounts on foreground', () => {
        const {getByTestId, queryByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        fireEvent.press(getByTestId('scan_server_qr.torch.button'));
        expect(getByTestId('scan_server_qr.camera').props.enableTorch).toBe(true);

        act(() => {
            appStateListener?.('background');
        });
        expect(queryByTestId('scan_server_qr.camera')).toBeNull();

        act(() => {
            appStateListener?.('active');
        });
        expect(getByTestId('scan_server_qr.camera')).toBeTruthy();
        expect(getByTestId('scan_server_qr.camera').props.enableTorch).toBe(false);
    });

    it('unmounts CameraView, disables torch, and ignores scans when navigation blurs, then remounts on focus', () => {
        const navListeners: Record<string, () => void> = {};
        const expoRouter = jest.requireMock('expo-router');
        const originalUseNavigation = expoRouter.useNavigation;
        expoRouter.useNavigation = jest.fn(() => ({
            ...originalUseNavigation(),
            isFocused: jest.fn(() => true),
            addListener: jest.fn((event: string, cb: () => void) => {
                navListeners[event] = cb;
                return jest.fn();
            }),
        }));

        try {
            const onScanned = jest.fn();
            const {getByTestId, queryByTestId} = renderWithIntl(
                <ScanServerQr
                    onClose={jest.fn()}
                    onScanned={onScanned}
                    theme={Preferences.THEMES.denim}
                />,
            );

            expect(useNavigation).toBeDefined();
            const staleBarcodeHandler = getByTestId('scan_server_qr.camera').props.onBarcodeScanned;
            fireEvent.press(getByTestId('scan_server_qr.torch.button'));
            expect(getByTestId('scan_server_qr.camera').props.enableTorch).toBe(true);

            act(() => {
                navListeners.blur?.();
            });
            expect(queryByTestId('scan_server_qr.camera')).toBeNull();

            // Even if a native barcode callback fires right after blur, it must be ignored.
            act(() => {
                staleBarcodeHandler({type: 'qr', data: 'https://chat.example.com'});
            });
            expect(onScanned).not.toHaveBeenCalled();

            act(() => {
                navListeners.focus?.();
            });
            expect(getByTestId('scan_server_qr.camera')).toBeTruthy();
            expect(getByTestId('scan_server_qr.camera').props.enableTorch).toBe(false);
        } finally {
            expoRouter.useNavigation = originalUseNavigation;
        }
    });

    it('re-checks camera permission when returning to foreground while denied', () => {
        jest.mocked(useCameraPermissions).mockReturnValue([
            makePermission({
                granted: false,
                canAskAgain: false,
                status: 'denied' as PermissionResponse['status'],
            }),
            requestPermissionMock,
            getPermissionMock,
        ]);

        renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        act(() => {
            appStateListener?.('background');
            appStateListener?.('active');
        });

        expect(getPermissionMock).toHaveBeenCalledTimes(1);
    });

    it('shows camera error state when CameraView emits onMountError', () => {
        const {getByTestId, getByText, queryByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={jest.fn()}
                theme={Preferences.THEMES.denim}
            />,
        );

        act(() => {
            getByTestId('scan_server_qr.camera').props.onMountError({message: 'No camera available'});
        });

        expect(queryByTestId('scan_server_qr.camera')).toBeNull();
        expect(getByTestId('scan_server_qr.camera_error')).toBeTruthy();
        expect(getByText('Camera unavailable')).toBeTruthy();
    });

    it('emits onScanned once and deduplicates rapid frames for a valid server QR', () => {
        const onScanned = jest.fn();
        const {getByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={onScanned}
                theme={Preferences.THEMES.denim}
            />,
        );

        const onBarcodeScanned = getByTestId('scan_server_qr.camera').props.onBarcodeScanned;
        act(() => {
            onBarcodeScanned({type: 'qr', data: 'bettermost://chat.example.com/landing'});
            onBarcodeScanned({type: 'qr', data: 'bettermost://chat.example.com/landing'});
        });

        expect(onScanned).toHaveBeenCalledTimes(1);
        expect(onScanned).toHaveBeenCalledWith({
            type: 'server',
            rawPayload: 'bettermost://chat.example.com/landing',
            serverUrl: 'chat.example.com',
            deepLink: {
                type: DeepLink.Server,
                url: 'bettermost://chat.example.com/landing',
                data: {serverUrl: 'chat.example.com'},
            },
        });
        expect(getByTestId('scan_server_qr.camera').props.onBarcodeScanned).toBeUndefined();
    });

    it('emits onScanned for a valid Mobile QR Login payload', () => {
        const onScanned = jest.fn();
        const qrPayload = `https://chat.example.com/login/mobile_qr?t=${validToken}`;
        const {getByTestId} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={onScanned}
                theme={Preferences.THEMES.denim}
            />,
        );

        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({type: 'qr', data: qrPayload});
        });

        expect(onScanned).toHaveBeenCalledTimes(1);
        expect(onScanned).toHaveBeenCalledWith(expect.objectContaining({
            type: 'mobile_qr_login',
            serverUrl: 'chat.example.com',
            token: validToken,
        }));
    });

    it('shows inline error banner on invalid QR and unlocks after cooldown or tap', () => {
        jest.useFakeTimers();
        const onScanned = jest.fn();
        const {getByTestId, queryByTestId, getByText} = renderWithIntl(
            <ScanServerQr
                onClose={jest.fn()}
                onScanned={onScanned}
                theme={Preferences.THEMES.denim}
            />,
        );

        // Scan invalid QR
        const firstHandler = getByTestId('scan_server_qr.camera').props.onBarcodeScanned;
        act(() => {
            firstHandler({type: 'qr', data: 'WIFI:T:WPA;S:Guest;P:secret;;'});

            // Duplicate frame during lock is ignored
            firstHandler({type: 'qr', data: 'https://chat.example.com'});
        });

        expect(onScanned).not.toHaveBeenCalled();
        expect(getByTestId('scan_server_qr.error_banner')).toBeTruthy();
        expect(getByText("This QR code isn't a valid Bettermost server or sign-in code.")).toBeTruthy();
        expect(getByTestId('scan_server_qr.camera').props.onBarcodeScanned).toBeUndefined();

        // Advancing cooldown resets lock and clears banner
        act(() => {
            jest.advanceTimersByTime(INVALID_QR_COOLDOWN_MS);
        });

        expect(queryByTestId('scan_server_qr.error_banner')).toBeNull();
        expect(getByTestId('scan_server_qr.camera').props.onBarcodeScanned).toBeDefined();

        // Scan another invalid QR, then tap the banner to immediately unlock
        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({type: 'qr', data: 'hello world'});
        });
        expect(getByTestId('scan_server_qr.error_banner')).toBeTruthy();

        fireEvent.press(getByTestId('scan_server_qr.error_banner'));
        expect(queryByTestId('scan_server_qr.error_banner')).toBeNull();

        // Now scanning a valid QR succeeds immediately
        act(() => {
            getByTestId('scan_server_qr.camera').props.onBarcodeScanned({type: 'qr', data: 'https://chat.example.com'});
        });
        expect(onScanned).toHaveBeenCalledTimes(1);
    });
});

describe('completeMobileQrSignInNavigation', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://qr.example.com');
        jest.mocked(determineRouteFromLaunchProps).mockResolvedValue({
            route: '/(authenticated)/(home)',
            params: {launchType: Launch.Normal, serverUrl: 'https://qr.example.com', coldStart: false},
        });
        jest.spyOn(NavigationStore, 'isModalOpen').mockReturnValue(false);
    });

    it('dismisses bottom sheets and modals, then replaces root route with authenticated launch route', async () => {
        jest.mocked(NavigationStore.isModalOpen).mockReturnValueOnce(true);

        await completeMobileQrSignInNavigation(true);

        expect(dismissBottomSheet).toHaveBeenCalledTimes(1);
        expect(dismissToStackRoot).toHaveBeenCalledTimes(2);
        expect(getActiveServerUrl).toHaveBeenCalledTimes(1);
        expect(determineRouteFromLaunchProps).toHaveBeenCalledWith({
            launchType: Launch.Normal,
            serverUrl: 'https://qr.example.com',
            coldStart: true,
        });
        expect(router.replace).toHaveBeenCalledWith({
            pathname: '/(authenticated)/(home)',
            params: propsToParams({
                launchType: Launch.Normal,
                serverUrl: 'https://qr.example.com',
                coldStart: false,
            }),
        });
    });
});
