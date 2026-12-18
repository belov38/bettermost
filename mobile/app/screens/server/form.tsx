// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useRef} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Keyboard, View} from 'react-native';

import Button from '@components/button';
import FloatingTextInput, {type FloatingTextInputRef} from '@components/floating_input/floating_text_input_label';
import FormattedText from '@components/formatted_text';
import {golosFonts, golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

type Props = {
    autoFocus?: boolean;
    buttonDisabled: boolean;
    connecting: boolean;
    disableServerUrl: boolean;
    handleConnect: () => void;
    handlePreauthSecretTextChanged: (text: string) => void;
    handleUrlTextChanged: (text: string) => void;
    onScanQr?: () => void;
    scannedServer?: boolean;
    preauthSecret?: string;
    preauthSecretError?: string;
    requiresPreauth: boolean;
    theme: Theme;
    url?: string;
    urlError?: string;
};

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    formContainer: {
        alignItems: 'center',
        maxWidth: 600,
        width: '100%',
        paddingHorizontal: 24,
    },
    fullWidth: {
        width: '100%',
    },
    chooseText: {
        alignSelf: 'flex-start',
        color: changeOpacity(theme.centerChannelColor, 0.64),
        marginTop: 8,
        ...golosTypography('Body', 75, 'Regular'),
    },
    connectButtonContainer: {
        width: '100%',
        marginTop: 22,
    },
    scanQrButtonContainer: {
        width: '100%',
        marginBottom: 20,
    },
    methodDivider: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        marginTop: 22,
        marginBottom: 4,
    },
    line: {
        flex: 1,
        height: 1,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.16),
    },
    method: {
        flexShrink: 1,
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    methodHelp: {
        textAlign: 'center',
        marginTop: 6,
        color: changeOpacity(theme.centerChannelColor, 0.74),
        ...golosTypography('Body', 75),
    },
    endAdornment: {
        top: 2,
    },
    inputsContainer: {
        gap: 24,
        width: '100%',
    },
}));

const messages = defineMessages({
    connect: {
        id: 'mobile.components.select_server_view.connect',
        defaultMessage: 'Connect',
    },
    connecting: {
        id: 'mobile.components.select_server_view.connecting',
        defaultMessage: 'Connecting',
    },
    preauthSecret: {
        id: 'mobile.components.select_server_view.sharedSecret',
        defaultMessage: 'Authentication secret',
    },
    preauthSecretHelp: {
        id: 'mobile.components.select_server_view.sharedSecretHelp',
        defaultMessage: 'The authentication secret shared by the administrator',
    },
    scanQrCode: {
        id: 'servers.sign_in.scan',
        defaultMessage: 'Sign in with a QR code',
    },
});

const ServerForm = ({
    autoFocus = false,
    buttonDisabled,
    connecting,
    disableServerUrl,
    handleConnect,
    handlePreauthSecretTextChanged,
    handleUrlTextChanged,
    onScanQr,
    scannedServer = false,
    preauthSecret = '',
    preauthSecretError,
    requiresPreauth,
    theme,
    url = '',
    urlError,
}: Props) => {
    const {formatMessage} = useIntl();
    const preauthSecretRef = useRef<FloatingTextInputRef>(null);
    const styles = getStyleSheet(theme);

    const onConnect = useCallback(() => {
        Keyboard.dismiss();
        handleConnect();
    }, [handleConnect]);

    const onPressScanQr = useCallback(() => {
        if (!onScanQr || connecting || disableServerUrl) {
            return;
        }
        Keyboard.dismiss();
        onScanQr();
    }, [connecting, disableServerUrl, onScanQr]);

    const onUrlSubmit = useCallback(() => {
        if (requiresPreauth) {
            preauthSecretRef.current?.focus();
        } else if (url.trim() && !buttonDisabled) {
            onConnect();
        }
    }, [requiresPreauth, url, buttonDisabled, onConnect]);

    const connectButtonTestId = buttonDisabled ? 'server_form.connect.button.disabled' : 'server_form.connect.button';

    return (
        <View style={styles.formContainer}>
            {!disableServerUrl && onScanQr && (
                <View style={styles.scanQrButtonContainer}>
                    <Button
                        textStyle={golosFonts.semiBold}
                        disabled={connecting}
                        emphasis={url?.trim() ? 'secondary' : 'primary'}
                        accessibilityLabel={formatMessage(messages.scanQrCode)}
                        iconName='camera-outline'
                        onPress={onPressScanQr}
                        size='lg'
                        testID='server_form.scan_qr.button'
                        text={formatMessage(messages.scanQrCode)}
                        theme={theme}
                    />
                    <FormattedText
                        defaultMessage='Your sign-in code is for your own phone only. Never share it.'
                        id='servers.sign_in.private'
                        style={styles.methodHelp}
                        testID='server_form.private_code_hint'
                    />
                    <View style={styles.methodDivider}>
                        <View style={styles.line}/>
                        <FormattedText
                            defaultMessage='Or use a server address'
                            id='servers.sign_in.address'
                            style={styles.method}
                        />
                        <View style={styles.line}/>
                    </View>
                    {scannedServer ? (
                        <FormattedText
                            defaultMessage='This code only contains a server address. Sign in after connecting.'
                            id='servers.sign_in.scanned_address'
                            style={styles.methodHelp}
                            testID='server_form.address_hint'
                        />
                    ) : (
                        <FormattedText
                            defaultMessage='No code? Ask your administrator for the address. You’ll still need to sign in.'
                            id='servers.sign_in.fallback'
                            style={styles.methodHelp}
                            testID='server_form.address_hint'
                        />
                    )}
                </View>
            )}
            <View style={styles.inputsContainer}>
                <FloatingTextInput
                    accessibleInput={true}
                    fontFamily={golosFonts.regular.fontFamily}
                    rawInput={true}
                    autoFocus={autoFocus}
                    enablesReturnKeyAutomatically={true}
                    editable={!disableServerUrl}
                    error={urlError}
                    keyboardType='url'
                    label={formatMessage({
                        id: 'mobile.components.select_server_view.enterServerUrl',
                        defaultMessage: 'Enter Server URL',
                    })}
                    onChangeText={handleUrlTextChanged}
                    onSubmitEditing={onUrlSubmit}
                    returnKeyType={requiresPreauth ? 'next' : 'go'}
                    testID='server_form.server_url.input'
                    theme={theme}
                    value={url}
                />
                {requiresPreauth && (
                    <View>
                        <FloatingTextInput
                            accessibleInput={true}
                            fontFamily={golosFonts.regular.fontFamily}
                            rawInput={true}
                            enablesReturnKeyAutomatically={true}
                            error={preauthSecretError}
                            label={formatMessage(messages.preauthSecret)}
                            onChangeText={handlePreauthSecretTextChanged}
                            onSubmitEditing={onConnect}
                            ref={preauthSecretRef}
                            returnKeyType='done'
                            secureTextEntry={true}
                            testID='server_form.preauth_secret.input'
                            theme={theme}
                            value={preauthSecret}
                        />
                        <FormattedText
                            {...messages.preauthSecretHelp}
                            style={styles.chooseText}
                            testID='server_form.preauth_secret_help'
                        />
                    </View>
                )}
            </View>

            <View style={styles.connectButtonContainer}>
                <Button
                    textStyle={golosFonts.semiBold}
                    disabled={buttonDisabled}
                    emphasis={!disableServerUrl && onScanQr && !url?.trim() ? 'secondary' : 'primary'}
                    onPress={onConnect}
                    testID={connectButtonTestId}
                    size='lg'
                    theme={theme}
                    text={formatMessage(connecting ? messages.connecting : messages.connect)}
                    showLoader={connecting}
                />
            </View>
        </View>
    );
};

export default ServerForm;
