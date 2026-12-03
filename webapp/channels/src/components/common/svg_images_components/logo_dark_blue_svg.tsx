// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {lowerPath, upperPath, wordmarkPath} from 'components/widgets/icons/brand_paths';

type Props = {
    width?: number;
    height?: number;
    className?: string;
};

export default ({width = 182, height = 30, className}: Props) => (
    <svg
        className={className}
        width={width}
        height={height}
        viewBox='0 0 322 48'
        aria-hidden={true}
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
