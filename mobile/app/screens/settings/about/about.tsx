// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Clipboard from '@react-native-clipboard/clipboard';
import {applicationId, nativeApplicationVersion, nativeBuildVersion} from 'expo-application';
import * as Updates from 'expo-updates';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {useIntl} from 'react-intl';
import {Text, View} from 'react-native';

import {getLicenseLoadMetric} from '@actions/remote/license';
import Config from '@assets/config.json';
import BrandMark from '@components/brand_mark';
import Button from '@components/button';
import FormattedText from '@components/formatted_text';
import SettingContainer from '@components/settings/container';
import {Screens} from '@constants';
import AboutLinks from '@constants/about_links';
import {SNACK_BAR_TYPE} from '@constants/snack_bar';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {useIsTablet} from '@hooks/device';
import {usePreventDoubleTap} from '@hooks/utils';
import OtaUpdates, {type OtaCheckStatus} from '@init/ota_updates';
import {navigateBack} from '@screens/navigation';
import {logWarning} from '@utils/log';
import {showSnackBar} from '@utils/snack_bar';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';
import {tryOpenURL} from '@utils/url';
import {onOpenLinkError} from '@utils/url/links';

import LearnMore from './learn_more';
import Subtitle from './subtitle';
import Title from './title';
import TosPrivacyContainer from './tos_privacy';

const BETTERMOST_BUNDLE_IDS = ['org.bettermost.mobile', 'org.bettermost.mobile.beta'];

const TABLET_EXTRA_PADDING = 20;

const getStyleSheet = makeStyleSheetFromTheme((theme) => {
    return {
        logoContainer: {
            alignItems: 'center',
            marginTop: 20,
        },

        // Extra inset on tablet around all About content (with SettingContainer's 20 → 40 horizontal total)
        tabletContentWrapper: {
            paddingHorizontal: TABLET_EXTRA_PADDING,
            paddingBottom: TABLET_EXTRA_PADDING,
        },
        lineStyles: {
            width: '100%',
            marginTop: 40,
            marginBottom: 24,
        },
        leftHeading: {
            ...typography('Body', 200, 'SemiBold'),
            marginRight: 8,
            color: theme.centerChannelColor,
        },
        rightHeading: {
            ...typography('Body', 200, 'Regular'),
            color: theme.centerChannelColor,
        },
        infoContainer: {
            flexDirection: 'column',
        },
        info: {
            color: theme.centerChannelColor,
            ...typography('Body', 200, 'Regular'),
        },
        licenseContainer: {
            flexDirection: 'row',
            marginTop: 20,
        },
        noticeContainer: {
            flexDirection: 'column',
        },
        noticeLink: {
            color: theme.linkColor,
            ...typography('Body', 50, 'Regular'),
        },
        hashContainer: {
            flexDirection: 'column',
        },
        footerTitleText: {
            color: changeOpacity(theme.centerChannelColor, 0.64),
            ...typography('Body', 50, 'SemiBold'),
        },
        footerText: {
            color: changeOpacity(theme.centerChannelColor, 0.64),
            ...typography('Body', 50),
            marginBottom: 10,
        },
        copyrightText: {
            marginBottom: 0,
        },
        tosPrivacyContainer: {
            flexDirection: 'row',
            marginBottom: 10,
        },
        group: {
            flexDirection: 'row',
            flexWrap: 'wrap',
        },
        copyInfoButtonContainer: {
            alignSelf: 'flex-start',
            maxWidth: '100%',
            marginTop: 10,
        },
        actionButtonsRow: {
            flexDirection: 'row',
            flexWrap: 'wrap',
            gap: 10,
            marginTop: 10,
        },
        otaStatusText: {
            color: changeOpacity(theme.centerChannelColor, 0.72),
            ...typography('Body', 75, 'Regular'),
            marginTop: 8,
        },
        thinLine: {
            height: 0.5,
            backgroundColor: changeOpacity(theme.centerChannelColor, 0.2),
            alignSelf: 'stretch',
            marginVertical: 32,
        },
    };
});

type AboutProps = {
    config: ClientConfig;
    license?: ClientLicense;
}
const About = ({config, license}: AboutProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const isTablet = useIsTablet();
    const serverUrl = useServerUrl();
    const [loadMetric, setLoadMetric] = useState<number | null>(null);
    const otaEnabled = Boolean(Updates.isEnabled);
    const updatesState = Updates.useUpdates();
    const [otaCheckBusy, setOtaCheckBusy] = useState(false);
    const [otaCheckStatus, setOtaCheckStatus] = useState<OtaCheckStatus | null>(null);
    const [otaReloadError, setOtaReloadError] = useState(false);

    const otaUpdateValue = useMemo(() => {
        if (!otaEnabled) {
            return '';
        }
        const channel = updatesState.currentlyRunning.channel ?? Updates.channel;
        const updateId = updatesState.currentlyRunning.updateId ?? Updates.updateId;
        const isEmbedded = updatesState.currentlyRunning.isEmbeddedLaunch ?? Updates.isEmbeddedLaunch;
        const label = !isEmbedded && updateId ? updateId.slice(0, 8) : intl.formatMessage({id: 'settings.about.ota_update.embedded', defaultMessage: 'Embedded'});
        return channel ? `${channel} · ${label}` : label;
    }, [intl, otaEnabled, updatesState.currentlyRunning.channel, updatesState.currentlyRunning.isEmbeddedLaunch, updatesState.currentlyRunning.updateId]);

    const otaUpdateReady = otaEnabled && (updatesState.isUpdatePending || otaCheckStatus === 'downloaded');
    const otaBusy = otaCheckBusy || updatesState.isChecking || updatesState.isDownloading;

    let otaCheckButtonText = intl.formatMessage({id: 'settings.about.ota_update.check', defaultMessage: 'Check for updates'});
    if (updatesState.isDownloading) {
        otaCheckButtonText = intl.formatMessage({id: 'settings.about.ota_update.downloading', defaultMessage: 'Downloading update...'});
    } else if (otaBusy) {
        otaCheckButtonText = intl.formatMessage({id: 'settings.about.ota_update.checking', defaultMessage: 'Checking for updates...'});
    }

    let otaStatusMessage = '';
    if (otaReloadError) {
        otaStatusMessage = intl.formatMessage({id: 'settings.about.ota_update.reload_error', defaultMessage: "Couldn't restart automatically. Please close and reopen the app."});
    } else if (!otaUpdateReady && otaCheckStatus === 'up-to-date') {
        otaStatusMessage = intl.formatMessage({id: 'settings.about.ota_update.up_to_date', defaultMessage: "You're on the latest update."});
    } else if (!otaUpdateReady && otaCheckStatus === 'error') {
        otaStatusMessage = intl.formatMessage({id: 'settings.about.ota_update.error', defaultMessage: "Couldn't check for updates."});
    }

    const handleCheckOtaUpdate = useCallback(async () => {
        if (otaBusy) {
            return;
        }
        setOtaCheckBusy(true);
        setOtaCheckStatus(null);
        setOtaReloadError(false);
        try {
            const result = await OtaUpdates.checkAndFetchUpdate();
            setOtaCheckStatus(result);
        } finally {
            setOtaCheckBusy(false);
        }
    }, [otaBusy]);

    const handleRestartForUpdate = useCallback(async () => {
        setOtaReloadError(false);
        try {
            await Updates.reloadAsync();
        } catch (error) {
            logWarning('[OTA] Failed to reload for update', error);
            setOtaReloadError(true);
        }
    }, []);

    useEffect(() => {
        const fetchLoadMetric = async () => {
            const isLicensed = license?.IsLicensed === 'true';
            const result = await getLicenseLoadMetric(serverUrl, config.Version, isLicensed);

            // Only set the metric if we got a number back
            if (result !== null && typeof result === 'number') {
                setLoadMetric(result);
            }
        };

        fetchLoadMetric();
    }, [config.Version, license?.IsLicensed, serverUrl]);

    const openURL = useCallback((url: string) => {
        const onError = () => {
            onOpenLinkError(intl);
        };

        tryOpenURL(url, onError);
    }, [intl]);

    const handleAboutTeam = usePreventDoubleTap(useCallback(() => {
        return openURL(Config.WebsiteURL);
    }, [openURL]));

    const handlePlatformNotice = usePreventDoubleTap(useCallback(() => {
        return openURL(Config.ServerNoticeURL);
    }, [openURL]));

    const handleMobileNotice = usePreventDoubleTap(useCallback(() => {
        return openURL(Config.MobileNoticeURL);
    }, [openURL]));

    const handleTermsOfService = usePreventDoubleTap(useCallback(() => {
        return openURL(AboutLinks.TERMS_OF_SERVICE);
    }, [openURL]));

    const handlePrivacyPolicy = usePreventDoubleTap(useCallback(() => {
        return openURL(AboutLinks.PRIVACY_POLICY);
    }, [openURL]));

    const version = config.Version;
    const buildNumber = config.BuildNumber?.trim();
    const showBuild = buildNumber && buildNumber !== version;
    const serverVersion = showBuild ? intl.formatMessage({id: 'settings.about.server.version.value', defaultMessage: '{version} (Build {buildNumber})'}, {version, buildNumber}) : version;

    useAndroidHardwareBackHandler(Screens.ABOUT, navigateBack);

    const copyToClipboard = useCallback(
        () => {
            const appVersion = intl.formatMessage({id: 'settings.about.app.version', defaultMessage: 'App Version: {version} (Build {number})'}, {version: nativeApplicationVersion, number: nativeBuildVersion});
            const server = showBuild ? intl.formatMessage({id: 'settings.about.server.version', defaultMessage: 'Server Version: {version} (Build {buildNumber})'}, {version, buildNumber}) : intl.formatMessage({id: 'settings.about.server.version.noBuild', defaultMessage: 'Server Version: {version}'}, {version});
            const database = intl.formatMessage({id: 'settings.about.database', defaultMessage: 'Database: {driverName}'}, {driverName: config.SQLDriverName});
            const databaseSchemaVersion = intl.formatMessage({id: 'settings.about.database.schema', defaultMessage: 'Database Schema Version: {version}'}, {version: config.SchemaVersion});
            let copiedString = `${appVersion}\n${server}\n${database}\n${databaseSchemaVersion}`;

            if (loadMetric !== null) {
                const loadMetricStr = intl.formatMessage({id: 'settings.about.license.load_metric', defaultMessage: 'Load Metric: {load}'}, {load: loadMetric});
                copiedString += `\n${loadMetricStr}`;
            }

            if (otaEnabled && otaUpdateValue) {
                const otaStr = intl.formatMessage({id: 'settings.about.ota_update', defaultMessage: 'OTA Update: {value}'}, {value: otaUpdateValue});
                copiedString += `\n${otaStr}`;
            }

            Clipboard.setString(copiedString);
            showSnackBar({barType: SNACK_BAR_TYPE.INFO_COPIED, sourceScreen: Screens.ABOUT});
        },
        [intl, showBuild, buildNumber, version, config.SQLDriverName, config.SchemaVersion, loadMetric, otaEnabled, otaUpdateValue],
    );

    return (
        <SettingContainer testID='about'>
            <View style={isTablet ? styles.tabletContentWrapper : undefined}>
                <View style={styles.logoContainer}>
                    <BrandMark
                        upperColor={theme.buttonBg}
                        lowerColor={theme.linkColor}
                        size={80}
                        testID='about.logo'
                    />
                    <Title
                        config={config}
                        license={license}
                    />
                    <Subtitle config={config}/>
                    <View
                        style={styles.thinLine}
                    />
                </View>

                <View style={styles.infoContainer}>
                    <View style={styles.group}>
                        <Text
                            style={styles.leftHeading}
                            testID='about.app_version.title'
                        >
                            {intl.formatMessage({id: 'settings.about.app.version.title', defaultMessage: 'App Version:'})}
                        </Text>
                        <Text
                            style={styles.rightHeading}
                            testID='about.app_version.value'
                        >
                            {intl.formatMessage({id: 'settings.about.app.version.value', defaultMessage: '{version} (Build {number})'},
                                {version: nativeApplicationVersion, number: nativeBuildVersion})}
                        </Text>
                    </View>
                    {otaEnabled && (
                        <View style={styles.group}>
                            <Text
                                style={styles.leftHeading}
                                testID='about.ota_update.title'
                            >
                                {intl.formatMessage({id: 'settings.about.ota_update.title', defaultMessage: 'OTA Update:'})}
                            </Text>
                            <Text
                                style={styles.rightHeading}
                                testID='about.ota_update.value'
                            >
                                {otaUpdateValue}
                            </Text>
                        </View>
                    )}
                    <View style={styles.group}>
                        <Text
                            style={styles.leftHeading}
                            testID='about.server_version.title'
                        >
                            {intl.formatMessage({id: 'settings.about.server.version.title', defaultMessage: 'Server Version:'})}
                        </Text>
                        <Text
                            style={styles.rightHeading}
                            testID='about.server_version.value'
                        >
                            {serverVersion}
                        </Text>
                    </View>
                    {loadMetric !== null && (
                        <View style={styles.group}>
                            <Text
                                style={styles.leftHeading}
                                testID='about.license_load_metric.title'
                            >
                                {intl.formatMessage({id: 'settings.about.license.load_metric.title', defaultMessage: 'Load Metric:'})}
                            </Text>
                            <Text
                                style={styles.rightHeading}
                                testID='about.license_load_metric.value'
                            >
                                {loadMetric}
                            </Text>
                        </View>
                    )}
                    <View style={styles.group}>
                        <Text
                            style={styles.leftHeading}
                            testID='about.database.title'
                        >
                            {intl.formatMessage({id: 'settings.about.database.title', defaultMessage: 'Database:'})}
                        </Text>
                        <Text
                            style={styles.rightHeading}
                            testID='about.database.value'
                        >
                            {config.SQLDriverName}
                        </Text>
                    </View>
                    <View style={styles.group}>
                        <Text
                            style={styles.leftHeading}
                            testID='about.database_schema_version.title'
                        >
                            {intl.formatMessage({id: 'settings.about.database.schema.title', defaultMessage: 'Database Schema Version:'})}
                        </Text>
                        <Text
                            style={styles.rightHeading}
                            testID='about.database_schema_version.value'
                        >
                            {config.SchemaVersion}
                        </Text>
                    </View>
                    <View style={otaEnabled ? styles.actionButtonsRow : styles.copyInfoButtonContainer}>
                        <Button
                            theme={theme}
                            onPress={copyToClipboard}
                            text={intl.formatMessage({id: 'settings.about.button.copyInfo', defaultMessage: 'Copy info'})}
                            testID={'about.copy_info'}
                            iconName='content-copy'
                            emphasis='tertiary'
                            size='m'
                        />
                        {otaEnabled && (otaUpdateReady ? (
                            <Button
                                theme={theme}
                                onPress={handleRestartForUpdate}
                                text={intl.formatMessage({id: 'settings.about.ota_update.restart', defaultMessage: 'Restart to apply update'})}
                                testID={'about.ota_restart'}
                                iconName='refresh'
                                emphasis='primary'
                                size='m'
                            />
                        ) : (
                            <Button
                                theme={theme}
                                onPress={handleCheckOtaUpdate}
                                text={otaCheckButtonText}
                                testID={'about.ota_check'}
                                iconName='refresh'
                                emphasis='tertiary'
                                size='m'
                                disabled={otaBusy}
                            />
                        ))}
                    </View>
                    {otaEnabled && Boolean(otaStatusMessage) && (
                        <Text
                            style={styles.otaStatusText}
                            testID='about.ota_status'
                        >
                            {otaStatusMessage}
                        </Text>
                    )}
                    {license?.IsLicensed === 'true' && (
                        <View style={styles.licenseContainer}>
                            <FormattedText
                                defaultMessage='Licensed to: {company}'
                                id={'settings.about.licensed'}
                                style={styles.info}
                                testID='about.licensee'
                                values={{company: license.Company}}
                            />
                        </View>
                    )}
                    <LearnMore
                        config={config}
                        license={license}
                        onPress={handleAboutTeam}
                    />
                    {!BETTERMOST_BUNDLE_IDS.includes(applicationId || '') &&
                    <FormattedText
                        defaultMessage='{site} is powered by Bettermost'
                        id={'settings.about.powered_by'}
                        style={styles.footerText}
                        testID='about.powered_by'
                        values={{site: config.SiteName}}
                    />
                    }
                    <View
                        style={styles.thinLine}
                    />
                    <FormattedText
                        defaultMessage='Based on Mattermost. Copyright 2015-{currentYear} Mattermost, Inc. All rights reserved'
                        id={'settings.about.copyright'}
                        style={[styles.footerText, styles.copyrightText]}
                        testID='about.copyright'
                        values={{currentYear: new Date().getFullYear()}}
                    />
                    <View style={styles.tosPrivacyContainer}>
                        <TosPrivacyContainer
                            config={config}
                            onPressPrivacyPolicy={handlePrivacyPolicy}
                            onPressTOS={handleTermsOfService}
                        />
                    </View>
                    <View style={styles.noticeContainer}>
                        <FormattedText
                            id={'settings.notice_text'}
                            defaultMessage='Bettermost is made possible by the open source software used in our {platform} and {mobile}.'
                            style={styles.footerText}
                            values={{
                                platform: (
                                    <FormattedText
                                        defaultMessage='server'
                                        id={'settings.notice_platform_link'}
                                        onPress={handlePlatformNotice}
                                        style={styles.noticeLink}
                                    />
                                ),
                                mobile: (
                                    <FormattedText
                                        defaultMessage='mobile apps'
                                        id={'settings.notice_mobile_link'}
                                        onPress={handleMobileNotice}
                                        style={[styles.noticeLink, {marginLeft: 5}]}
                                    />
                                ),
                            }}
                            testID='about.notice_text'
                        />
                    </View>
                    <View style={styles.hashContainer}>
                        <View>
                            <FormattedText
                                defaultMessage='Build Hash:'
                                id={'about.hash'}
                                style={styles.footerTitleText}
                                testID='about.build_hash.title'
                            />
                            <Text
                                style={styles.footerText}
                                testID='about.build_hash.value'
                            >
                                {config.BuildHash}
                            </Text>
                        </View>
                        <View>
                            <FormattedText
                                defaultMessage='EE Build Hash:'
                                id={'about.hashee'}
                                style={styles.footerTitleText}
                                testID='about.build_hash_enterprise.title'
                            />
                            <Text
                                style={styles.footerText}
                                testID='about.build_hash_enterprise.value'
                            >
                                {config.BuildHashEnterprise}
                            </Text>
                        </View>
                    </View>
                    <View style={{marginBottom: 20}}>
                        <FormattedText
                            defaultMessage='Build Date:'
                            id={'about.date'}
                            style={styles.footerTitleText}
                            testID='about.build_date.title'
                        />
                        <Text
                            style={styles.footerText}
                            testID='about.build_date.value'
                        >
                            {config.BuildDate}
                        </Text>
                    </View>
                </View>
            </View>
        </SettingContainer>
    );
};

export default About;
