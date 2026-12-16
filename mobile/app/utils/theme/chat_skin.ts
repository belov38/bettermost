// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Platform, type TextStyle} from 'react-native';

import chatSkins from '@constants/chat_skins.json';
import {authorIndex, resolveSkin} from '@constants/skin_engine';

export function chatSkinKey(theme: Theme) {
    const key = theme.type?.toLowerCase();
    return key && Object.prototype.hasOwnProperty.call(chatSkins, key) ? key as keyof typeof chatSkins : undefined;
}

export function chatSkinLabel(theme: Theme) {
    const key = chatSkinKey(theme);
    return key && chatSkins[key].type.replace(/(Light|Dark)$/, ' $1');
}

export function bubbleColor(theme: Theme, own: boolean) {
    const skin = resolveSkin(theme);
    if (skin?.layout !== 'bubbles') {
        return undefined;
    }
    return own ? skin.own : skin.received;
}

type Skin = ReturnType<typeof resolveSkin>;

// iOS uses the registered family and weight, Android looks up the asset filename.
export function skinFont(skin: Skin, bold = false): TextStyle {
    if (!skin || skin.font === 'default') {
        return {};
    }

    let fontFamily: string;
    if (skin.font === 'system') {
        fontFamily = Platform.OS === 'ios' ? 'System' : 'sans-serif';
    } else if (skin.font === 'openSans') {
        fontFamily = bold ? 'OpenSans-SemiBold' : 'OpenSans';
    } else {
        const face = bold ? 'Inter-SemiBold' : 'Inter-Regular';
        fontFamily = Platform.OS === 'ios' ? 'Inter' : face;
    }

    return {fontFamily, fontWeight: bold ? '600' : '400'};
}

export function avatarRadius(theme: Theme, size: number) {
    return Math.min(resolveSkin(theme)?.avatarRadius ?? size / 2, size / 2);
}

export function authorColor(theme: Theme, userId: string) {
    const accents = resolveSkin(theme)?.authors;
    if (!accents?.length) {
        return undefined;
    }

    return accents[authorIndex(userId) % accents.length];
}
