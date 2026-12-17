// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Preferences} from 'mattermost-redux/constants';
import {readOptions, resolvePalette, resolveSkin, systemBase, writeOptions} from 'mattermost-redux/constants/skin_engine';
import type {Theme} from 'mattermost-redux/selectors/entities/preferences';

export const fonts = {
    default: '"Open Sans", sans-serif',
    openSans: '"Open Sans", sans-serif',
    inter: 'Inter, "Open Sans", sans-serif',
    system: 'system-ui, -apple-system, "Segoe UI", sans-serif',
};

let unsubscribe: (() => void) | undefined;
let properties: string[] = [];

export function applyChatSkin(base: Theme, refresh: () => void, allowed?: string[]): Theme {
    unsubscribe?.();
    unsubscribe = undefined;
    const root = document.documentElement;
    for (const name of properties) {
        root.style.removeProperty(name);
    }
    properties = [];
    delete root.dataset.chatSkin;
    delete root.dataset.chatLayout;
    delete root.dataset.navigationSkin;
    delete root.dataset.chatHideOwn;
    delete root.dataset.chatFont;

    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const classic = systemBase(base, Boolean(media?.matches), allowed);
    if (classic) {
        media?.addEventListener?.('change', refresh);
        unsubscribe = () => media?.removeEventListener?.('change', refresh);
        return Preferences.THEMES[classic];
    }
    const key = resolvePalette(base, Boolean(media?.matches), allowed);
    if (!key) {
        return base;
    }
    const theme = {...Preferences.THEMES[key], type: base.type, skin: writeOptions(base, readOptions(base, allowed))};
    if (media && readOptions(base).mode === 'system') {
        media.addEventListener?.('change', refresh);
        unsubscribe = () => media.removeEventListener?.('change', refresh);
    }
    const skin = resolveSkin(theme);
    if (!skin) {
        return theme;
    }
    root.dataset.chatSkin = key;
    root.dataset.chatLayout = skin.layout;
    root.dataset.navigationSkin = skin.navigation;
    root.dataset.chatHideOwn = String(skin.hideOwnAvatar);
    root.dataset.chatFont = skin.font;
    const radius = skin.bubbleRadius + 'px';
    const corner = Math.min(3, skin.bubbleRadius) + 'px';
    const top = skin.tail === 'top';
    const incoming = top ? `${corner} ${radius} ${radius}` : `${radius} ${radius} ${radius} ${corner}`;
    const values: Record<string, string> = {
        font: fonts[skin.font],
        size: skin.size + 'px',
        code: skin.codeSize + 'px',
        composer: skin.composerSize + 'px',
        radius: skin.radius + 'px',
        avatar: skin.avatarRadius + 'px',
        input: skin.inputRadius + 'px',
        'input-bg': skin.inputBg || 'var(--center-channel-bg)',
        'input-border': skin.inputBorder || 'rgba(var(--center-channel-color-rgb), 0.16)',
        gap: {compact: '2px', normal: '4px', relaxed: '8px'}[skin.density],
        brightness: String(skin.imageBrightness),
        paper: skin.gradient.length ? `linear-gradient(145deg, ${skin.gradient.join(', ')})` : 'none',
        bubble: skin.received || 'transparent',
        own: skin.own || 'transparent',
        'bubble-radius': skin.layout === 'glass' ? radius : incoming,
        'own-radius': top ? `${radius} ${corner} ${radius} ${radius}` : `${radius} ${radius} ${corner}`,
    };
    if (skin.tile) {
        values.wallpaper = `url("data:image/svg+xml,${encodeURIComponent(skin.tile)}")`;
    }
    for (let i = 0; i < 3; i++) {
        values['author-' + i] = skin.authors[i] || skin.authors[0] || 'inherit';
    }
    for (const [token, value] of Object.entries(values)) {
        const name = '--chat-' + token;
        root.style.setProperty(name, value);
        properties.push(name);
    }
    return theme;
}
