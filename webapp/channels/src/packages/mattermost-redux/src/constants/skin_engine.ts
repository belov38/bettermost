// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import palettes from './chat_skins.json';
import styles from './skin_styles.json';

type Variant = keyof typeof palettes;
type ThemeLike = {type?: string; skin?: string};
type SkinTheme = ThemeLike & {centerChannelBg: string; linkColor: string};
type Font = 'default' | 'system' | 'inter' | 'openSans';
type Density = 'compact' | 'normal' | 'relaxed';

export type SkinOptions = {
    mode?: 'system' | 'light' | 'dark';
    lightPalette?: string;
    darkPalette?: string;
    layout?: string;
    chat?: string;
    font?: Font;
    size?: number;
    codeSize?: number;
    composerSize?: number;
    density?: Density;
    radius?: number;
    wallpaper?: boolean;
};

export type NavigationStyle = 'standard' | 'telegram' | 'whatsapp' | 'discord' | 'linear';

export function hasConversationRows(style?: NavigationStyle) {
    return style === 'telegram' || style === 'whatsapp';
}

export function channelMark(label: string, id: string) {
    let hash = 0;
    for (const char of id) {
        hash = ((hash * 31) + char.charCodeAt(0)) >>> 0;
    }
    const colors = ['#2478af', '#148073', '#946031', '#8057b1', '#b74968', '#4865b5'];
    return {letter: Array.from(label.trim())[0]?.toUpperCase() || '#', color: colors[hash % colors.length]};
}

// Never substitute an older cached message or expose a special post as plain text.
export function conversationPreview(last: number, created: number, deleted: number, type: string, message: string) {
    if (!last || last !== created || deleted || type) {
        return '';
    }
    return message.slice(0, 160).replace(/\s+/g, ' ').trim();
}

export type Profile = {
    navigation: NavigationStyle;
    font: Font;
    size: number;
    codeSize: number;
    composerSize: number;
    radius: number;
    avatarRadius: number;
    inputRadius: number;
    bubbleRadius: number;
    density: Density;
    layout: 'flat' | 'bubbles' | 'glass';
    tail: 'top' | 'bottom';
    hideOwnAvatar: boolean;
    gradient: string[];
    tile: string;
    own: string;
    received: string;
    authors: string[];
    inputBg: string;
    inputBorder: string;
    imageBrightness: number;
    native: boolean;
};

export const families = Object.keys(palettes).filter((key) => key.endsWith('light')).map((key) => key.slice(0, -5));

function variant(key: string): key is Variant {
    return Object.prototype.hasOwnProperty.call(palettes, key);
}

export function skinLabel(family: string): string {
    const key = family + 'light';
    return variant(key) ? palettes[key].type.slice(0, -5) : family;
}

const range = (min: number, max: number) => (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const oneOf = (list: string[]) => (value: unknown) => typeof value === 'string' && list.includes(value);
const checks: Record<keyof SkinOptions, (value: unknown) => boolean> = {
    mode: oneOf(['system', 'light', 'dark']),
    lightPalette: oneOf(families.map((family) => family + 'light')),
    darkPalette: oneOf(families.map((family) => family + 'dark')),
    layout: oneOf(families),
    chat: oneOf(families),
    font: oneOf(['system', 'inter', 'openSans', 'default']),
    density: oneOf(['compact', 'normal', 'relaxed']),
    size: range(12, 22),
    codeSize: range(10, 20),
    composerSize: range(12, 22),
    radius: range(0, 24),
    wallpaper: (value) => typeof value === 'boolean',
};

export function parseOptions(json: string): SkinOptions {
    const data = JSON.parse(json);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.entries(data).every(([key, value]) => {
        return Object.prototype.hasOwnProperty.call(checks, key) && checks[key as keyof SkinOptions](value);
    })) {
        throw new Error('Invalid skin options');
    }
    return data;
}

// The first skin editors preserve extra fields, but drop an unknown preset ID
// in a known field. Store newer references separately when mixing with their
// original presets. Keep the original web editor's palette order.
const originalFamilies = new Set(['whatsapp', 'telegram', 'discord', 'linear', 'nord', 'dracula', 'glass', 'oled']);
const presetFields = ['layout', 'chat', 'lightPalette', 'darkPalette'] as const;

// The old web editor fills in its first permitted palette on every edit when
// the matching variant is blocked. Other explicit legacy edits still win.
function isLegacyFallback(theme: ThemeLike, field: keyof SkinOptions, value: unknown, allowed: string[]) {
    if (!theme.type || (field !== 'lightPalette' && field !== 'darkPalette')) {
        return false;
    }
    const side = field === 'lightPalette' ? 'light' : 'dark';
    if (allowed.includes(theme.type.toLowerCase().replace(/(light|dark)$/, side))) {
        return false;
    }
    const fallback = Array.from(originalFamilies).find((family) => allowed.includes(family + side));
    return Boolean(fallback && value === fallback + side);
}

// Saved preferences may contain fields written by a newer client. Only interpret
// known values, but keep unknown fields when editing a different setting.
function savedFields(theme: ThemeLike, allowed?: string[]): Record<string, unknown> {
    try {
        const data = theme.skin && JSON.parse(theme.skin);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return {};
        }
        for (const field of presetFields) {
            const key = 'preset.' + field;
            if (checks[field](data[key])) {
                if (data[field] == null || (allowed?.includes(data[key]) && isLegacyFallback(theme, field, data[field], allowed))) {
                    data[field] = data[key];
                }
                delete data[key];
            }
        }
        return data;
    } catch {
        return {};
    }
}

export function readOptions(theme: ThemeLike, allowed?: string[]): SkinOptions {
    const options: SkinOptions = Object.fromEntries(Object.entries(savedFields(theme, allowed)).filter(([key, value]) => {
        return Object.prototype.hasOwnProperty.call(checks, key) && checks[key as keyof SkinOptions](value);
    }));
    if (allowed?.length) {
        for (const field of ['layout', 'chat'] as const) {
            const id = options[field];
            if (id && !allowed.includes(id + 'light') && !allowed.includes(id + 'dark')) {
                delete options[field];
            }
        }
        for (const field of ['lightPalette', 'darkPalette'] as const) {
            const id = options[field];
            if (id && !allowed.includes(id)) {
                delete options[field];
            }
        }
    }
    return options;
}

export function writeOptions(theme: ThemeLike, options: SkinOptions): string {
    const extra = Object.entries(savedFields(theme)).filter(([key]) => !Object.prototype.hasOwnProperty.call(checks, key));
    const data: Record<string, unknown> = {...Object.fromEntries(extra), ...options};
    const family = theme.type?.toLowerCase().replace(/(light|dark)$/, '');
    if (family && originalFamilies.has(family)) {
        for (const field of presetFields) {
            const value = options[field];
            if (value && !originalFamilies.has(value.replace(/(light|dark)$/, ''))) {
                data['preset.' + field] = value;
                delete data[field];
            }
        }
    }
    return JSON.stringify(data);
}

export function exportSkin(theme: ThemeLike): string {
    return JSON.stringify({version: 1, type: theme.type, options: readOptions(theme)}, null, 2);
}

export function importSkin(json: string, allowed?: string[]): {type: string; skin: string} {
    const data = JSON.parse(json);
    const key = typeof data?.type === 'string' ? data.type.toLowerCase() : '';
    if (data?.version !== 1 || !variant(key)) {
        throw new Error('Unknown skin');
    }
    const options = parseOptions(JSON.stringify(data.options));
    if (allowed?.length && [key, options.lightPalette, options.darkPalette].some((id) => id && !allowed.includes(id))) {
        throw new Error('Unavailable palette');
    }
    if (allowed?.length && [options.chat, options.layout].some((id) => id && !allowed.includes(id + 'light') && !allowed.includes(id + 'dark'))) {
        throw new Error('Unavailable style');
    }
    return {type: palettes[key].type, skin: writeOptions(palettes[key], options)};
}

// The stored type identifies the base preset. Do not overwrite it when the OS changes.
export function resolvePalette(theme: ThemeLike, dark: boolean, allowed?: string[]): Variant | undefined {
    const key = theme.type?.toLowerCase() || '';
    if (!variant(key) || (allowed?.length && !allowed.includes(key))) {
        return undefined;
    }
    const config = readOptions(theme, allowed);
    const system = dark ? 'dark' : 'light';
    const original = key.endsWith('dark') ? 'dark' : 'light';
    const mode = config.mode === 'system' ? system : config.mode || original;
    const pair = key.replace(/(light|dark)$/, mode);
    const override = mode === 'dark' ? config.darkPalette : config.lightPalette;
    for (const candidate of [override, pair, key]) {
        if (candidate && variant(candidate) && (!allowed?.length || allowed.includes(candidate))) {
            return candidate;
        }
    }
    return undefined;
}

const defaults: Profile = {
    navigation: 'standard',
    font: 'default',
    size: 16,
    codeSize: 14,
    composerSize: 16,
    radius: 8,
    avatarRadius: 99,
    inputRadius: 8,
    bubbleRadius: 16,
    density: 'normal',
    layout: 'flat',
    tail: 'bottom',
    hideOwnAvatar: false,
    gradient: [],
    tile: '',
    own: '',
    received: '',
    authors: [],
    inputBg: '',
    inputBorder: '',
    imageBrightness: 1,
    native: false,
};

function profile(id: string): Profile {
    return {...defaults, ...styles[id as Variant]} as Profile;
}

// Reuse computed styles across rows; callers pass immutable theme objects.
const resolved = new WeakMap<ThemeLike, Profile>();
export function resolveSkinProfile(theme: SkinTheme): Profile | undefined {
    const key = theme.type?.toLowerCase() || '';
    if (!variant(key)) {
        return undefined;
    }
    const cached = resolved.get(theme);
    if (cached) {
        return cached;
    }
    const options = readOptions(theme);
    const family = key.replace(/(light|dark)$/, '');
    const [r, g, b] = [1, 3, 5].map((offset) => parseInt(theme.centerChannelBg.slice(offset, offset + 2), 16));
    const mode = (0.299 * r) + (0.587 * g) + (0.114 * b) < 128 ? 'dark' : 'light';
    const base = profile(family + mode);
    const layout = profile((options.layout || family) + mode);
    const chat = profile((options.chat || family) + mode);
    const result: Profile = {
        ...layout,
        font: options.font || base.font,
        size: options.size ?? base.size,
        codeSize: options.codeSize ?? base.codeSize,
        composerSize: options.composerSize ?? base.composerSize,
        density: options.density || layout.density,
        radius: options.radius ?? layout.radius,
        inputRadius: options.radius ?? layout.inputRadius,
        bubbleRadius: options.radius ?? chat.bubbleRadius,
        layout: chat.layout,
        tail: chat.tail,
        hideOwnAvatar: chat.hideOwnAvatar,
        gradient: options.wallpaper === false ? [] : chat.gradient,
        tile: options.wallpaper === false ? '' : chat.tile,
        own: chat.own,
        received: chat.received,
        authors: layout.authors.length === 1 ? [theme.linkColor] : layout.authors,
    };
    result.native = base.native && layout.native && chat.layout === 'flat' &&
        (['font', 'size', 'codeSize', 'composerSize', 'density', 'radius', 'inputRadius'] as const).every((field) => result[field] === base[field]);
    resolved.set(theme, result);
    return result;
}

// A palette-only preset keeps each client's original component styles. The
// editors still need the full profile to let users customize those defaults.
export function resolveSkin(theme: SkinTheme): Profile | undefined {
    const skin = resolveSkinProfile(theme);
    return skin?.native ? undefined : skin;
}

// Keep an author's color stable across devices, including when a thread is re-ordered.
export function authorIndex(userId = ''): number {
    let hash = 0;
    for (const char of userId) {
        hash = ((hash * 31) + char.charCodeAt(0)) >>> 0;
    }
    return hash % 3;
}

export type AppearanceMode = NonNullable<SkinOptions['mode']>;

export function systemBase(theme: ThemeLike, dark: boolean, allowed?: string[]) {
    if ((theme.type === 'Denim' || theme.type === 'Onyx') && readOptions(theme).mode === 'system' && (!allowed?.length || (allowed.includes('denim') && allowed.includes('onyx')))) {
        return dark ? 'onyx' : 'denim';
    }
    return undefined;
}

export function onboardingChoices(allowed: string[], mode: AppearanceMode, dark: boolean, custom: boolean) {
    const system = dark ? 'dark' : 'light';
    const side = mode === 'system' ? system : mode;
    const choices: Array<{family: string; key: Variant | 'denim' | 'onyx'; label: string; skin?: string}> = [];
    const base = side === 'dark' ? 'onyx' : 'denim';
    const skin = mode === 'system' ? JSON.stringify({mode}) : undefined;
    if (allowed.includes(base) && (!skin || (custom && allowed.includes('denim') && allowed.includes('onyx')))) {
        choices.push({family: 'default', key: base, label: 'Bettermost', skin});
    }
    const featured = ['telegram', 'whatsapp', 'discord', 'linear'];
    for (const family of [...featured, ...families.filter((id) => !featured.includes(id))]) {
        const key = family + side;
        if (variant(key) && allowed.includes(key) && (mode !== 'system' || (custom && allowed.includes(family + 'light') && allowed.includes(family + 'dark')))) {
            choices.push({family, key, label: skinLabel(family), skin});
        }
    }
    return choices;
}

export function onboardingPreferences(userId: string, theme?: ThemeLike) {
    const preferences = [{user_id: userId, category: 'display_settings', name: 'skin_onboarding', value: 'done'}];
    if (theme) {
        preferences.push({user_id: userId, category: 'theme', name: '', value: JSON.stringify(theme)});
    }
    return preferences;
}
