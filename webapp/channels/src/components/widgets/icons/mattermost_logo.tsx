// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {useIntl} from 'react-intl';

import BrandMark from './brand_mark';

export default function MattermostLogo(props: React.HTMLAttributes<HTMLSpanElement>) {
    const {formatMessage} = useIntl();
    return (
        <span {...props}>
            <BrandMark
                role='img'
                aria-hidden={undefined}
                aria-label={formatMessage({id: 'generic_icons.mattermost', defaultMessage: 'Bettermost Logo'})}
            />
        </span>
    );
}
