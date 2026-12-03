// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {lowerPath, upperPath} from 'renderer/components/Images/brand_paths';

export default function LoadingIcon() {
    return (
        <svg
            width='104'
            height='104'
            viewBox='0 0 100 100'
            aria-hidden='true'
        >
            <path
                className='LoadingAnimation__upper'
                d={upperPath}
            />
            <path
                className='LoadingAnimation__lower'
                d={lowerPath}
            />
        </svg>
    );
}
