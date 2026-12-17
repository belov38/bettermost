// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Preferences} from '@constants';
import chatSkins from '@constants/chat_skins.json';
import {resolveSkin} from '@constants/skin_engine';

import {authorColor, avatarRadius, bubbleColor, chatSkinKey, chatSkinLabel, skinFont} from './chat_skin';

import {parseThemePreference} from './';

describe('chat skins', () => {
    it.each(Object.entries(chatSkins))('restores %s from saved preferences', (key, saved) => {
        const theme = parseThemePreference(JSON.stringify(saved))!;
        expect(chatSkinKey(theme)).toBe(key);
        expect(chatSkinLabel(theme)).toMatch(/ (Light|Dark)$/);
        expect(theme).toBe(Preferences.THEMES[key as ThemeKey]);
        if (/^(whatsapp|telegram)/.test(key)) {
            expect(bubbleColor(theme, true)).not.toBe(bubbleColor(theme, false));
        } else {
            expect(bubbleColor(theme, true)).toBeUndefined();
        }
    });

    it.each(['null', 'not json', '[]', 'false'])('ignores unusable saved theme %s', (value) => {
        expect(parseThemePreference(value)).toBeUndefined();
    });

    it('combines independent chat, layout and text settings', () => {
        const theme = {
            ...Preferences.THEMES.nordlight,
            skin: JSON.stringify({layout: 'linear', chat: 'telegram', font: 'inter', size: 18, radius: 0, wallpaper: false}),
        };
        const profile = resolveSkin(theme);
        expect(profile).toMatchObject({size: 18, layout: 'bubbles', radius: 0, inputRadius: 0, bubbleRadius: 0, tile: '', gradient: []});
        expect(bubbleColor(theme, true)).toBe(bubbleColor(Preferences.THEMES.telegramlight, true));
        expect(avatarRadius(theme, 40)).toBe(avatarRadius(Preferences.THEMES.linearlight, 40));
        expect(skinFont(profile, true).fontFamily).toMatch(/^Inter/);
        expect(skinFont(profile, true).fontWeight).toBe('600');
    });

    it('limits avatar radius and keeps non-skin controls unchanged', () => {
        expect(avatarRadius(Preferences.THEMES.telegramdark, 30)).toBe(15);
        expect(avatarRadius(Preferences.THEMES.denim, 32)).toBe(16);
        expect(authorColor(Preferences.THEMES.denim, 'user')).toBeUndefined();
        expect(skinFont(undefined)).toEqual({});
    });

    it('keeps old preferences separate from the original Mattermost skin and its system mode', () => {
        expect(parseThemePreference('{"type":"Mattermost"}')).toBe(Preferences.THEMES.denim);
        expect(parseThemePreference('{"type":"Mattermost Dark"}')).toBe(Preferences.THEMES.indigo);
        const saved = JSON.stringify({type: 'MattermostLight', skin: '{"mode":"system"}'});
        const night = parseThemePreference(saved, true)!;
        expect(chatSkinKey(night)).toBe('mattermostlight');
        expect(night.sidebarBg).toBe(Preferences.THEMES.mattermostdark.sidebarBg);
        expect(resolveSkin(night)).toBeUndefined();
        expect(resolveSkin({...night, skin: '{"size":16}'})).toBeUndefined();
        expect(resolveSkin({...night, skin: '{"radius":4}'})).toMatchObject({radius: 4, inputRadius: 4});
        expect(resolveSkin({...night, skin: '{"size":18}'})).toMatchObject({size: 18, composerSize: 15, inputRadius: 12});
        expect(avatarRadius(night, 40)).toBe(20);
        expect(avatarRadius(Preferences.THEMES.slackdark, 40)).toBe(6);
    });

    it('does not activate a skin on a matching custom palette', () => {
        const custom: Theme = {...Preferences.THEMES.telegramdark, type: 'custom'};
        expect(chatSkinKey(custom)).toBeUndefined();
        expect(bubbleColor(custom, false)).toBeUndefined();
    });
});
