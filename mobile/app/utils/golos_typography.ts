// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Platform, StyleSheet} from 'react-native';

import {type FontSizes, type FontTypes, typography} from '@utils/typography';

import type {MarkdownTextStyles} from '@typings/global/markdown';

// iOS selects a face by family and weight. React Native on Android looks
// up the bundled TTF filename, treating a weight of 600 as a regular asset.
export const golosFonts = StyleSheet.create({
    regular: {
        fontFamily: Platform.OS === 'ios' ? 'Golos Text' : 'GolosText-Regular',
        fontWeight: '400',
    },
    semiBold: {
        fontFamily: Platform.OS === 'ios' ? 'Golos Text' : 'GolosText-SemiBold',
        fontWeight: '600',
    },
});

// Retain the app's existing size, leading and tracking. Only sign-in and
// agent surfaces opt in to Golos Text; shared discussions keep their fonts.
export function golosTypography(type: FontTypes, size: FontSizes, weight?: 'Regular' | 'SemiBold') {
    const metrics = typography(type, size, weight);
    return {...metrics, ...(metrics.fontWeight === '600' ? golosFonts.semiBold : golosFonts.regular)};
}

// Never mutate the shared theme cache. Preserve monospaced code and true
// italics, which are not part of the two bundled faces.
export function golosMarkdownStyles(styles: MarkdownTextStyles): MarkdownTextStyles {
    const result = {...styles};
    for (const key of ['mention', 'link', 'error']) {
        result[key] = {...styles[key], ...golosFonts.regular};
    }
    for (const key of ['strong', 'table_header_row', 'heading1', 'heading2', 'heading3', 'heading4', 'heading5', 'heading6']) {
        result[key] = {...styles[key], ...golosFonts.semiBold};
    }
    return result;
}
