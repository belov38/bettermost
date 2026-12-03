// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import BrandMark from '@components/brand_mark';
import {View as ViewConstants} from '@constants';

type Props = {
    theme: Theme;
}

const SystemAvatar = ({theme}: Props) => {
    return (
        <BrandMark
            upperColor={theme.centerChannelColor}
            size={ViewConstants.PROFILE_PICTURE_SIZE}
        />
    );
};

export default SystemAvatar;
