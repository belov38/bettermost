// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {withObservables} from '@nozbe/watermelondb/react';
import React, {type ComponentType, createContext, useEffect, useMemo, useState} from 'react';
import {Appearance, useColorScheme} from 'react-native';

import {Preferences} from '@constants';
import {queryThemePreferences} from '@queries/servers/preference';
import {observeAllowedThemesKeys, observeCurrentTeamId} from '@queries/servers/system';
import {parseThemePreference, updateThemeIfNeeded} from '@utils/theme';

import type {PreferenceModel} from '@database/models/server';
import type Database from '@nozbe/watermelondb/Database';

type Props = {
    currentTeamId?: string;
    allowedThemeKeys: string[];
    children: React.ReactNode;
    themes: PreferenceModel[];
}

type WithThemeProps = {
    theme: Theme;
}

export function getDefaultThemeByAppearance(): Theme {
    if (Appearance.getColorScheme() === 'dark') {
        return Preferences.THEMES.onyx;
    }
    return Preferences.THEMES.denim;
}

export const ThemeContext = createContext(getDefaultThemeByAppearance());
const {Consumer, Provider} = ThemeContext;

export const ThemeProvider = ({currentTeamId, children, themes, allowedThemeKeys}: Props) => {
    const dark = useColorScheme() === 'dark';
    const value = (themes.find((t) => t.name === currentTeamId) || themes.find((t) => t.name === ''))?.value;

    // Memoize by the serialized value, since WatermelonDB mutates preference models in place.
    const theme = useMemo(() => {
        const saved = value && parseThemePreference(value, dark, allowedThemeKeys);
        return saved || (dark ? Preferences.THEMES.onyx : Preferences.THEMES.denim);
    }, [value, dark, allowedThemeKeys]);

    useEffect(() => {
        updateThemeIfNeeded(theme);
    }, [theme]);

    return (<Provider value={theme}>{children}</Provider>);
};

export const CustomThemeProvider = ({theme, children}: {theme: Theme; children: React.ReactNode}) => {
    return (<Provider value={theme}>{children}</Provider>);
};

export function withTheme<T extends WithThemeProps>(Component: ComponentType<T>): ComponentType<T> {
    return function ThemeComponent(props) {
        return (
            <Consumer>
                {(theme: Theme) => (
                    <Component
                        {...props}
                        theme={theme}
                    />
                )}
            </Consumer>
        );
    };
}

export function useTheme(): Theme {
    return React.useContext(ThemeContext);
}

export function useThemeByAppearanceWithDefault(themeProp?: Theme): Theme {
    const [theme, setTheme] = useState<Theme>(() => {
        return themeProp || getDefaultThemeByAppearance();
    });

    useEffect(() => {
        const listener = Appearance.addChangeListener(() => {
            const newTheme = getDefaultThemeByAppearance();
            if (theme !== newTheme) {
                setTheme(newTheme);
            }
        });

        return () => listener.remove();
    }, [theme]);

    return theme;
}

const enhancedThemeProvider = withObservables([], ({database}: {database: Database}) => ({
    currentTeamId: observeCurrentTeamId(database),
    allowedThemeKeys: observeAllowedThemesKeys(database),
    themes: queryThemePreferences(database).observeWithColumns(['value']),
}));

export default enhancedThemeProvider(ThemeProvider);
