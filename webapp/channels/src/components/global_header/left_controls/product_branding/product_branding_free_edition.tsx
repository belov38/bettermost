// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type JSX} from 'react';
import {useSelector} from 'react-redux';

import {getLicense} from 'mattermost-redux/selectors/entities/general';

import MattermostLogo from 'components/common/svg_images_components/logo_dark_blue_svg';

import {LicenseSkus} from 'utils/constants';

const ProductBrandingFreeEdition = (): JSX.Element => {
    const license = useSelector(getLicense);

    const badgeText = license?.SkuShortName === LicenseSkus.Entry ? 'ENTRY EDITION' : '';

    return (
        <span className='globalHeader-leftControls-productBranding-freeEdition'>
            <MattermostLogo
                className='globalHeader-leftControls-productBranding-freeEdition-logo'
                width={116}
                height={20}
            />
            {badgeText && (
                <span className='globalHeader-leftControls-productBranding-freeEdition-badge'>
                    {badgeText}
                </span>
            )}
        </span>
    );
};

export default ProductBrandingFreeEdition;
