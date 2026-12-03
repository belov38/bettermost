// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {lowerPath, upperPath, wordmarkPath} from './brand_paths';

type Props = {
    width?: number;
    height?: number;
}

export default ({width = 170, height = 28}: Props) => (
    <svg
        width={width}
        height={height}
        viewBox='0 0 322 48'
        aria-hidden='true'
    >
        <g transform='scale(.48)'>
            <path
                d={upperPath}
                fill='var(--button-bg)'
            />
            <path
                d={lowerPath}
                fill='var(--link-color)'
            />
        </g>
        <path
            d={wordmarkPath}
            transform='translate(51 4)'
            fill='var(--center-channel-color)'
        />
    </svg>
);
