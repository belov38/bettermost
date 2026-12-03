// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

import React from 'react';

import {lowerPath, upperPath} from './brand_paths';

type Props = React.SVGProps<SVGSVGElement> & {size?: number | string};

export default function BrandMark({size = '1em', ...props}: Props) {
    return (
        <svg
            viewBox='0 0 100 100'
            width={size}
            height={size}
            fill='currentColor'
            aria-hidden={true}
            {...props}
        >
            <path d={upperPath}/>
            <path d={lowerPath}/>
        </svg>
    );
}
