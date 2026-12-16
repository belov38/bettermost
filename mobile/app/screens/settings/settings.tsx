// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import React, {useCallback} from 'react';
import {useIntl} from 'react-intl';
import {Platform} from 'react-native';

import {handleGotoLocation} from '@actions/remote/command';
import {goToAgentEnvironment} from '@agents/screens/navigation';
import MenuDivider from '@components/menu_divider';
import SettingContainer from '@components/settings/container';
import SettingItem from '@components/settings/item';
import {Screens} from '@constants';
import {useServerDisplayName, useServerUrl} from '@context/server';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {usePreventDoubleTap} from '@hooks/utils';
import {navigateBack, navigateToSettingsScreen} from '@screens/navigation';
import {copyServerAddress} from '@utils/server/address';

import ReportProblem from './report_problem';

type SettingsProps = {
    helpLink: string;
    showHelp: boolean;
    siteName: string;
    isHarnessEnabled?: boolean;
}

const Settings = ({helpLink, showHelp, siteName, isHarnessEnabled = false}: SettingsProps) => {
    const intl = useIntl();
    const canCopy = useManagedConfig<ManagedConfig>()?.copyAndPasteProtection !== 'true';
    const serverUrl = useServerUrl();
    const serverDisplayName = useServerDisplayName();

    const serverName = siteName || serverDisplayName;

    useAndroidHardwareBackHandler(Screens.SETTINGS, navigateBack);

    const goToNotifications = usePreventDoubleTap(useCallback(() => {
        navigateToSettingsScreen(Screens.SETTINGS_NOTIFICATION);
    }, []));

    const goToDisplaySettings = usePreventDoubleTap(useCallback(() => {
        navigateToSettingsScreen(Screens.SETTINGS_DISPLAY);
    }, []));

    const goToAbout = usePreventDoubleTap(useCallback(() => {
        const title = intl.formatMessage({id: 'settings.about', defaultMessage: 'About {appTitle}'}, {appTitle: serverName});

        navigateToSettingsScreen(Screens.ABOUT, {headerTitle: title});
    }, [intl, serverName]));

    const goToAdvancedSettings = usePreventDoubleTap(useCallback(() => {
        navigateToSettingsScreen(Screens.SETTINGS_ADVANCED);
    }, []));

    const copyAddress = usePreventDoubleTap(useCallback(() => {
        copyServerAddress(serverUrl, intl);
    }, [serverUrl, intl]));

    const openAgentEnvironment = usePreventDoubleTap(useCallback(() => {
        goToAgentEnvironment();
    }, []));

    const openHelp = usePreventDoubleTap(useCallback(() => {
        if (helpLink) {
            handleGotoLocation(serverUrl, intl, helpLink);
        }
    }, [helpLink, intl, serverUrl]));

    return (
        <SettingContainer testID='settings'>
            <SettingItem
                onPress={goToNotifications}
                optionName='notification'
                testID='settings.notifications.option'
            />
            <SettingItem
                onPress={goToDisplaySettings}
                optionName='display'
                testID='settings.display.option'
            />
            {isHarnessEnabled && (
                <SettingItem
                    onPress={openAgentEnvironment}
                    optionName='agent_environment'
                    testID='settings.agent_environment.option'
                />
            )}
            <SettingItem
                onPress={goToAdvancedSettings}
                optionName='advanced_settings'
                testID='settings.advanced_settings.option'
            />
            {canCopy && (
                <SettingItem
                    description={intl.formatMessage({id: 'servers.address.hint', defaultMessage: 'An address alone does not sign anyone in.'})}
                    onPress={copyAddress}
                    optionName='copy_server_address'
                    testID='settings.copy_server_address.option'
                    type='default'
                />
            )}
            <SettingItem
                icon='information-outline'
                label={intl.formatMessage({id: 'settings.about', defaultMessage: 'About {appTitle}'}, {appTitle: serverName})}
                onPress={goToAbout}
                optionName='about'
                testID='settings.about.option'
            />
            {Platform.OS === 'android' && <MenuDivider/>}
            {showHelp &&
                <SettingItem
                    onPress={openHelp}
                    optionName='help'
                    separator={false}
                    testID='settings.help.option'
                    type='link'
                />
            }
            <ReportProblem/>
        </SettingContainer>
    );
};

export default Settings;
