// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useFocusEffect, useNavigation} from 'expo-router';
import {useCallback} from 'react';
import {Platform, StatusBar} from 'react-native';
import tinycolor from 'tinycolor2';

// The app stack assumes a sidebar-colored header. The composer and a private
// agent conversation instead extend their content color into the safe area.
export default function useAgentStatusBar(backgroundColor: string) {
    const navigation = useNavigation();
    useFocusEffect(useCallback(() => {
        const light = tinycolor(backgroundColor).isLight();
        if (Platform.OS === 'android') {
            navigation.setOptions({
                statusBarStyle: light ? 'dark' : 'light',
                statusBarBackgroundColor: backgroundColor,
            });
            return () => navigation.setOptions({statusBarStyle: undefined, statusBarBackgroundColor: undefined});
        }

        const entry = StatusBar.pushStackEntry({barStyle: light ? 'dark-content' : 'light-content'});
        return () => StatusBar.popStackEntry(entry);
    }, [backgroundColor, navigation]));
}
