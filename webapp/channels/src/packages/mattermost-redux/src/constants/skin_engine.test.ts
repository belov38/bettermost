// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import palettes from './chat_skins.json';
import {exportSkin, families, importSkin, parseOptions, readOptions, resolvePalette, resolveSkin, writeOptions} from './skin_engine';

describe('Skin engine', () => {
    test.each(families)('pairs both modes for %s', (family) => {
        for (const dark of [false, true]) {
            const key = family + (dark ? 'dark' : 'light');
            const preset = palettes[key as keyof typeof palettes];
            expect(resolvePalette(preset, !dark)).toBe(key);
            expect(resolvePalette({...preset, skin: '{"mode":"system"}'}, !dark)).not.toBe(key);
            expect(resolveSkin(preset)).toBeDefined();
        }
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
