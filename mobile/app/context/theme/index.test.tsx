// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {render, screen} from '@testing-library/react-native';
import React from 'react';
import {Text, useColorScheme} from 'react-native';

import {Preferences} from '@constants';
import {parseThemePreference} from '@utils/theme';

import {ThemeProvider, useTheme} from './index';

import type {PreferenceModel} from '@database/models/server';

jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({__esModule: true, default: jest.fn()}));

const Current = () => {
    const theme = useTheme();
    return <Text>{theme.type + ' ' + theme.centerChannelBg}</Text>;
};

describe('ThemeProvider', () => {
    it('follows appearance changes and re-reads in-place preference edits without losing the original skin', () => {
        const pref = {
            name: 'team',
            value: JSON.stringify({type: 'TelegramLight', skin: JSON.stringify({mode: 'system', darkPalette: 'norddark'})}),
        } as PreferenceModel;
        const props = {currentTeamId: 'team', themes: [pref], allowedThemeKeys: ['telegramlight', 'telegramdark', 'norddark']};
        jest.mocked(useColorScheme).mockReturnValue('light');
        const view = render(<ThemeProvider {...props}><Current/></ThemeProvider>);
        expect(screen.getByText('TelegramLight ' + Preferences.THEMES.telegramlight.centerChannelBg)).toBeTruthy();
        jest.mocked(useColorScheme).mockReturnValue('dark');
        view.rerender(<ThemeProvider {...props}><Current/></ThemeProvider>);
        expect(screen.getByText('TelegramLight ' + Preferences.THEMES.norddark.centerChannelBg)).toBeTruthy();
        pref.value = JSON.stringify({type: 'TelegramLight', skin: JSON.stringify({mode: 'dark'})});
        view.rerender(<ThemeProvider {...props}><Current/></ThemeProvider>);
        expect(screen.getByText('TelegramLight ' + Preferences.THEMES.telegramdark.centerChannelBg)).toBeTruthy();
    });

    it('falls back to the global preference rather than an unrelated team', () => {
        const themes = [
            {name: 'other', value: JSON.stringify({type: 'NordDark'})},
            {name: '', value: JSON.stringify({type: 'Denim'})},
        ] as PreferenceModel[];
        render(
            <ThemeProvider
                currentTeamId='team'
                themes={themes}
                allowedThemeKeys={['norddark', 'denim']}
            >
                <Current/>
            </ThemeProvider>,
        );
        expect(screen.getByText('Denim ' + Preferences.THEMES.denim.centerChannelBg)).toBeTruthy();
    });

    it('drops restricted styles and handles a policy matching no mobile presets', () => {
        const saved = JSON.stringify({type: 'TelegramLight', skin: '{"layout":"linear","chat":"discord","size":18}'});
        expect(parseThemePreference(saved, false, ['telegramlight'])?.skin).toBe('{"size":18}');
        expect(parseThemePreference(saved, false, [])).toBeUndefined();
        expect(parseThemePreference(JSON.stringify({type: 'TelegramLight'}), false, ['denim'])).toBeUndefined();
    });

    it('ignores invalid options and respects allowed variants', () => {
        const saved = {type: 'TelegramLight', skin: '{"mode":"dark","darkPalette":"norddark"}'};
        const theme = parseThemePreference(JSON.stringify(saved), true, ['telegramlight', 'telegramdark']);
        expect(theme?.centerChannelBg).toBe(Preferences.THEMES.telegramdark.centerChannelBg);
        expect(parseThemePreference(JSON.stringify({...saved, skin: '{"size":27}'}))).toBe(Preferences.THEMES.telegramlight);
        expect(parseThemePreference(JSON.stringify({...saved, type: 'Denim'}))).toBe(Preferences.THEMES.denim);
    });
});
