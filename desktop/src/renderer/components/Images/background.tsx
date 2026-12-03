// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

export default function BackgroundImage() {
    return (
        <div
            aria-hidden='true'
            style={{
                position: 'fixed',
                inset: 0,
                backgroundColor: 'var(--center-channel-bg)',
                backgroundImage: 'repeating-linear-gradient(112deg, transparent 0 70px, rgba(var(--link-color-rgb), 0.055) 71px 72px)',
            }}
        />
    );
}
