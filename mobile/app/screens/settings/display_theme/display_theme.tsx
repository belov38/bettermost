// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useState} from 'react';
import {useIntl} from 'react-intl';
import {Alert} from 'react-native';

import {savePreference} from '@actions/remote/preference';
import SettingContainer from '@components/settings/container';
import {Preferences, Screens} from '@constants';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import useDidUpdate from '@hooks/did_update';
import {usePreventDoubleTap} from '@hooks/utils';
import {navigateBack} from '@screens/navigation';

import CustomTheme from './custom_theme';
import SkinEditor from './skin_editor';
import messages from './skin_labels';
import {ThemeTiles} from './theme_tiles';

type DisplayThemeProps = {
    allowedThemeKeys: string[];
    allowCustomThemes?: boolean;
    currentTeamId: string;
    currentUserId: string;
}
const DisplayTheme = ({allowedThemeKeys, allowCustomThemes = true, currentTeamId, currentUserId}: DisplayThemeProps) => {
    const intl = useIntl();
    const serverUrl = useServerUrl();
    const theme = useTheme();
    const [customTheme, setCustomTheme] = useState(theme.type?.toLowerCase() === 'custom' ? theme : undefined);

    const saveTheme = useCallback(async (next: Theme) => {
        const result = await savePreference(serverUrl, [{
            category: Preferences.CATEGORIES.THEME,
            name: currentTeamId,
            user_id: currentUserId,
            value: JSON.stringify(next),
        }]);
        if (result?.error) {
            Alert.alert(intl.formatMessage(messages.saveError));
            return false;
        }
        return true;
    }, [currentTeamId, currentUserId, serverUrl, intl]);

    const handleThemeChange = usePreventDoubleTap(useCallback(async (themeSelected: string) => {
        const preset = allowedThemeKeys.includes(themeSelected) && Preferences.THEMES[themeSelected as ThemeKey];
        const next = themeSelected === 'custom' && allowCustomThemes ? customTheme : preset;
        if (next) {
            await saveTheme(next);
        }
    }, [allowedThemeKeys, allowCustomThemes, customTheme, saveTheme]));

    useDidUpdate(() => {
        // when the user selects any of the predefined theme when the current theme is custom, the custom theme will disappear.
        // by storing the current theme in the state, the custom theme will remain, and the user can switch back to it
        if (theme.type?.toLowerCase() === 'custom') {
            setCustomTheme(theme);
        }
    }, [theme.type]);

    useAndroidHardwareBackHandler(Screens.SETTINGS_DISPLAY_THEME, navigateBack);

    return (
        <SettingContainer testID='theme_display_settings'>
            {allowCustomThemes && (
                <SkinEditor
                    key={JSON.stringify([currentTeamId, theme.type, theme.skin, allowedThemeKeys])}
                    theme={theme}
                    allowed={allowedThemeKeys}
                    save={saveTheme}
                />
            )}
            <ThemeTiles
                allowedThemeKeys={allowedThemeKeys}
                onThemeChange={handleThemeChange}
                selectedTheme={theme.type}
            />
            {allowCustomThemes && customTheme && (
                <CustomTheme
                    setTheme={handleThemeChange}
                    displayTheme={'custom'}
                />
            )}
        </SettingContainer>
    );
};

export default DisplayTheme;
