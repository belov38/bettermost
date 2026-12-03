// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

import React from 'react';
import Svg, {Path, type SvgProps} from 'react-native-svg';

import {lowerPath, upperPath} from './brand_paths';

type Props = SvgProps & {
    size: number;
    upperColor: string;
    lowerColor?: string;
};

export default function BrandMark({size, upperColor, lowerColor = upperColor, ...props}: Props) {
    return (
        <Svg
            width={size}
            height={size}
            viewBox='0 0 100 100'
            {...props}
        >
            <Path
                d={upperPath}
                fill={upperColor}
            />
            <Path
                d={lowerPath}
                fill={lowerColor}
            />
        </Svg>
    );
}
