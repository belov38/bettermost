// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import BrandMark from '@components/brand_mark';

import type {StyleProp, ViewStyle} from 'react-native';

type Props = {
    theme: Theme;
    styles: StyleProp<ViewStyle>;
};

export default function ChatSvg({theme, styles}: Props) {
    return (
        <BrandMark
            upperColor={theme.buttonBg}
            lowerColor={theme.linkColor}
            size={189}
            style={styles}
        />
    );
}
