// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {LinearGradient} from 'expo-linear-gradient';
import React, {memo} from 'react';
import {StyleSheet} from 'react-native';
import {SvgXml} from 'react-native-svg';

import {resolveSkin} from '@constants/skin_engine';

// A single native pattern repeats the local artwork without mounting a tree per tile.
function pattern(tile: string) {
    const width = tile.match(/width=['"](\d+)/)?.[1];
    const height = tile.match(/height=['"](\d+)/)?.[1];
    const group = tile.replace(/^<svg [^>]*?height=['"]\d+['"]/, '<g').replace('</svg>', '</g>');
    return `<svg width="100%" height="100%"><defs><pattern id="wall" patternUnits="userSpaceOnUse" width="${width}" height="${height}">${group}</pattern></defs><rect width="100%" height="100%" fill="url(#wall)"/></svg>`;
}

function ChatWallpaper({theme}: {theme: Theme}) {
    const skin = resolveSkin(theme);
    if (!skin) {
        return null;
    }

    const {gradient, tile} = skin;
    const [start, end, ...rest] = gradient;
    if (!start && !tile) {
        return null;
    }

    const fallback = start || theme.centerChannelBg;
    return (
        <LinearGradient
            pointerEvents='none'
            style={StyleSheet.absoluteFill}
            colors={[fallback, end || fallback, ...rest]}
            start={{x: 0, y: 0}}
            end={{x: 1, y: 1}}
        >
            {Boolean(tile) && <SvgXml xml={pattern(tile)}/>}
        </LinearGradient>
    );
}

export default memo(ChatWallpaper);
