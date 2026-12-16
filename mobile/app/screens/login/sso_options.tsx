// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Image, type ImageSource} from 'expo-image';
import React from 'react';
import {useIntl} from 'react-intl';
import {StyleSheet, View} from 'react-native';

import Button from '@components/button';
import {Sso} from '@constants';
import {golosFonts} from '@utils/golos_typography';

import type {CompassIconName} from '@components/compass_icon';

type SsoInfo = {
    text: string;
    imageSrc?: ImageSource;
    compassIcon?: CompassIconName;
};

type Props = {
    goToSso: (ssoType: string) => void;
    intuneAuthService?: string;
    isIntuneEnabled?: boolean;
    ssoOptions: SsoWithOptions;
    theme: Theme;
}

const SsoOptions = ({goToSso, intuneAuthService, isIntuneEnabled, ssoOptions, theme}: Props) => {
    const {formatMessage} = useIntl();

    const getSsoButtonOptions = ((ssoType: string): SsoInfo => {
        const sso: SsoInfo = {} as SsoInfo;
        const options = ssoOptions[ssoType];
        switch (ssoType) {
            case Sso.SAML:
                sso.text = options.text || formatMessage({id: 'mobile.login_options.saml', defaultMessage: 'SAML'});
                if (isIntuneEnabled && intuneAuthService?.toLocaleLowerCase() === ssoType.toLocaleLowerCase()) {
                    sso.imageSrc = require('@assets/images/Icon_EntraID.png');
                } else {
                    sso.compassIcon = 'lock';
                }
                break;
            case Sso.GITLAB:
                sso.text = formatMessage({id: 'mobile.login_options.gitlab', defaultMessage: 'GitLab'});
                sso.imageSrc = require('@assets/images/Icon_Gitlab.png');
                break;
            case Sso.GOOGLE:
                sso.text = formatMessage({id: 'mobile.login_options.google', defaultMessage: 'Google'});
                sso.imageSrc = require('@assets/images/Icon_Google.png');
                break;
            case Sso.OFFICE365:
                sso.text = formatMessage({id: 'mobile.login_options.entraid', defaultMessage: 'Entra ID'});
                sso.imageSrc = require('@assets/images/Icon_EntraID.png');
                break;
            case Sso.OPENID:
                sso.text = options.text || formatMessage({id: 'mobile.login_options.openid', defaultMessage: 'Open ID'});
                sso.imageSrc = require('@assets/images/Icon_Openid.png');
                break;

            default:
        }
        return sso;
    });

    const enabledSSOs = Object.keys(ssoOptions).filter((ssoType: string) => ssoOptions[ssoType].enabled);

    return (
        <View style={styles.container}>
            {enabledSSOs.map((ssoType) => {
                const {compassIcon, text, imageSrc} = getSsoButtonOptions(ssoType);
                return (
                    <Button
                        key={ssoType}
                        accessibilityLabel={text}
                        onPress={() => goToSso(ssoType)}
                        textStyle={styles.label}
                        labelNumberOfLines={0}
                        size='lg'
                        theme={theme}
                        iconName={compassIcon}
                        emphasis='secondary'
                        iconComponent={imageSrc ? (
                            <Image
                                source={imageSrc}
                                style={styles.logoStyle}
                                cachePolicy='memory'
                            />
                        ) : undefined}
                        text={text}
                        testID={`login_options.sso.${ssoType}`}
                    />
                );
            })}
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        marginVertical: 20,
        gap: 12,
    },
    label: {
        ...golosFonts.semiBold,
        flexShrink: 1,
        textAlign: 'center',
    },
    logoStyle: {
        height: 18,
        marginRight: 5,
        width: 18,
    },
});

export default SsoOptions;
