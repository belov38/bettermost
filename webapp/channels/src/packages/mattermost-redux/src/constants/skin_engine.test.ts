// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import palettes from './chat_skins.json';
import {channelMark, conversationPreview, exportSkin, families, importSkin, onboardingChoices, onboardingPreferences, parseOptions, readOptions, resolvePalette, resolveSkin, systemBase, writeOptions} from './skin_engine';

describe('Skin engine', () => {
    test.each(families)('pairs both modes for %s', (family) => {
        for (const dark of [false, true]) {
            const key = family + (dark ? 'dark' : 'light');
            const preset = palettes[key as keyof typeof palettes];
            expect(resolvePalette(preset, !dark)).toBe(key);
            expect(resolvePalette({...preset, skin: '{"mode":"system"}'}, !dark)).not.toBe(key);
            expect(Boolean(resolveSkin(preset))).toBe(family !== 'mattermost');
        }
    });

    test('Mattermost restores the original palettes and leaves the native layout intact', () => {
        expect(palettes.mattermostlight).toMatchObject({type: 'MattermostLight', sidebarBg: '#1e325c', centerChannelBg: '#ffffff'});
        expect(palettes.mattermostdark).toMatchObject({type: 'MattermostDark', sidebarBg: '#202228', centerChannelBg: '#191b1f'});
        const theme = {...palettes.mattermostlight, skin: '{"mode":"system"}'};
        expect(resolvePalette(theme, true)).toBe('mattermostdark');
        expect(resolveSkin(theme)).toBeUndefined();
        expect(resolveSkin({...theme, skin: '{"size":14,"radius":4}'})).toBeUndefined();
        expect(resolveSkin({...theme, skin: '{"size":18}'})).toMatchObject({size: 18, composerSize: 14, inputRadius: 4});
        expect(resolveSkin({...theme, skin: '{"size":18,"chat":"telegram"}'})).toMatchObject({size: 18, layout: 'bubbles'});
    });

    test('Slack uses flat messages with rounded square avatars in both modes', () => {
        for (const preset of [palettes.slacklight, palettes.slackdark]) {
            expect(resolveSkin(preset)).toMatchObject({layout: 'flat', avatarRadius: 6, density: 'compact', gradient: []});
        }
        const theme = {...palettes.slacklight, skin: '{"mode":"system","darkPalette":"mattermostdark"}'};
        const imported = importSkin(exportSkin(theme));
        expect(imported).toEqual({type: 'SlackLight', skin: theme.skin});
        expect(resolvePalette(imported, true)).toBe('mattermostdark');
        expect(resolvePalette(imported, true, ['slacklight', 'slackdark'])).toBe('slackdark');
    });

    test('preserves newer mix-ins when an older editor replaces only the fields it understands', () => {
        const options = {layout: 'slack', chat: 'mattermost', lightPalette: 'slacklight', darkPalette: 'mattermostdark'};
        const theme = {...palettes.telegramlight, skin: writeOptions(palettes.telegramlight, options)};
        const saved = JSON.parse(theme.skin);
        for (const field of Object.keys(options)) {
            delete saved[field];
        }
        const edited = {...theme, skin: JSON.stringify({...saved, size: 18, chat: 'discord'})};
        expect(readOptions(edited)).toEqual({...options, size: 18, chat: 'discord'});
        expect(readOptions(edited, ['telegramlight'])).toEqual({size: 18});
        expect(writeOptions(edited, {size: 18})).toBe('{"size":18}');
        expect(JSON.parse(exportSkin(theme)).options).toEqual(options);
        expect(importSkin(exportSkin(theme)).skin).toBe(theme.skin);
    });

    test.each(['light', 'dark'] as const)('ignores an older editor’s automatic %s fallback when the matching base variant is restricted', (side) => {
        const base = side === 'light' ? palettes.telegramdark : palettes.telegramlight;
        const field = side === 'light' ? 'lightPalette' : 'darkPalette';
        const allowed = [base.type.toLowerCase(), 'slack' + side, 'discord' + side, 'whatsapp' + side];
        const saved = JSON.parse(writeOptions(base, {mode: 'system', [field]: 'slack' + side}));
        const edited = {...base, skin: JSON.stringify({...saved, size: 18, [field]: 'whatsapp' + side})};
        expect(readOptions(edited, allowed)).toMatchObject({[field]: 'slack' + side, size: 18});
        expect(resolvePalette(edited, side === 'dark', allowed)).toBe('slack' + side);
        expect(resolvePalette(edited, side === 'dark', allowed.filter((id) => !id.startsWith('slack')))).toBe('whatsapp' + side);

        const explicit = {...base, skin: JSON.stringify({...saved, [field]: 'discord' + side})};
        expect(resolvePalette(explicit, side === 'dark', allowed)).toBe('discord' + side);
    });

    test('controls, fonts, wallpaper, chat and palette can be combined and exchanged', () => {
        const options = {mode: 'system', darkPalette: 'norddark', layout: 'linear', chat: 'telegram', font: 'inter', size: 18, radius: 0};
        const base = {...palettes.oledlight, skin: JSON.stringify(options)};
        const imported = importSkin(exportSkin(base));
        const variant = resolvePalette(imported, true)!;
        expect(variant).toBe('norddark');
        const profile = resolveSkin({...palettes[variant], ...imported})!;
        expect(profile).toMatchObject({font: 'inter', size: 18, radius: 0, inputRadius: 0, bubbleRadius: 0, layout: 'bubbles', density: 'compact'});
        expect(profile.tile).toContain('svg');
        expect(resolveSkin({...base, skin: JSON.stringify({...options, wallpaper: false})})).toMatchObject({gradient: [], tile: ''});
    });

    test('honors allowed palettes, including on mode changes and imports', () => {
        const base = {...palettes.telegramlight, skin: '{"mode":"system","darkPalette":"norddark"}'};
        expect(resolvePalette(base, true, ['telegramlight'])).toBe('telegramlight');
        expect(() => importSkin(exportSkin(base), ['telegramlight'])).toThrow();
        expect(() => importSkin(exportSkin({...base, skin: '{"layout":"glass"}'}), ['telegramlight'])).toThrow();
    });

    test('removes unavailable styles on edit and retains newer fields without rendering them', () => {
        const theme = {...palettes.telegramlight, skin: '{"chat":"discord","layout":"linear","size":18,"future":true}'};
        const options = readOptions(theme, ['telegramlight']);
        expect(options).toEqual({size: 18});
        const skin = writeOptions(theme, {...options, radius: 4});
        expect(JSON.parse(skin)).toEqual({size: 18, radius: 4, future: true});
        expect(resolveSkin({...theme, skin})).toMatchObject({layout: 'bubbles', size: 18, radius: 4});
        expect(resolvePalette(theme, false, ['telegramdark'])).toBeUndefined();
    });

    test.each(['null', '[]', '{"font":"unknown"}', '{"size":99}', '{"radius":1.5}', '{"tile":"url(test)"}', '{"__proto__":1}'])('rejects %s and recovers saved preferences', (skin) => {
        expect(() => parseOptions(skin)).toThrow();
        expect(readOptions({skin})).toEqual({});
    });

    test('does not style legacy themes or accept unknown formats', () => {
        expect(resolveSkin({...palettes.telegramlight, type: 'custom'})).toBeUndefined();
        expect(() => importSkin('{"version":2,"type":"NordLight","options":{}}')).toThrow();
    });
});

describe('First sign-in appearance', () => {
    const allowed = ['denim', 'onyx', 'telegramlight', 'telegramdark', 'discorddark'];

    test('system requires both variants and permission to customize', () => {
        expect(onboardingChoices(allowed, 'system', true, true).map((choice) => choice.key)).toEqual(['onyx', 'telegramdark']);
        expect(onboardingChoices(allowed, 'system', false, false)).toEqual([]);
        expect(onboardingChoices(['discorddark'], 'dark', false, false)).toEqual([{key: 'discorddark', family: 'discord', label: 'Discord'}]);
        expect(systemBase({type: 'Denim', skin: '{"mode":"system"}'}, true, allowed)).toBe('onyx');
        expect(systemBase({type: 'Denim', skin: '{"mode":"system"}'}, true, ['denim'])).toBeUndefined();
    });

    test('skip only completes onboarding, selection saves a global preference in the same batch', () => {
        const done = {user_id: 'me', category: 'display_settings', name: 'skin_onboarding', value: 'done'};
        expect(onboardingPreferences('me')).toEqual([done]);
        expect(onboardingPreferences('me', palettes.telegramdark)).toEqual([done, {user_id: 'me', category: 'theme', name: '', value: JSON.stringify(palettes.telegramdark)}]);
    });
});

describe('Skin navigation', () => {
    test('the layout controls navigation independently of chat and palette', () => {
        expect(resolveSkin({...palettes.telegramlight, skin: '{"layout":"discord","chat":"whatsapp"}'})).toMatchObject({navigation: 'discord', layout: 'bubbles'});
        expect(resolveSkin(palettes.lineardark)?.navigation).toBe('linear');
        expect(resolveSkin(palettes.nordlight)?.navigation).toBe('standard');
    });

    test('initials handle non-Latin names and preserve the color across renames', () => {
        const mark = channelMark(' дизайн', 'id');
        expect(mark.letter).toBe('Д');
        expect(channelMark('🎨 Art', 'id')).toEqual({...mark, letter: '🎨'});
    });

    test('only shows current, regular, undeleted messages', () => {
        expect(conversationPreview(3, 3, 0, '', 'Hello\n  team')).toBe('Hello team');
        expect(conversationPreview(3, 2, 0, '', 'stale')).toBe('');
        expect(conversationPreview(3, 3, 5, '', 'deleted')).toBe('');
        expect(conversationPreview(3, 3, 0, 'burn_on_read', 'special')).toBe('');
    });
});
