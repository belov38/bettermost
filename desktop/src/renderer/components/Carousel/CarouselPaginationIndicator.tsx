// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React from 'react';
import {useIntl} from 'react-intl';

import 'renderer/css/components/Button.scss';
import './CarouselPaginationIndicator.scss';

type CarouselPaginationIndicatorProps = {
    pages: number;
    activePage: number;
    disabled?: boolean;
    onClick?: (pageIndex: number) => void;
};

function CarouselPaginationIndicator({
    pages,
    activePage,
    disabled,
    onClick = () => null,
}: CarouselPaginationIndicatorProps) {
    const {formatMessage} = useIntl();
    return (
        <div className='CarouselPaginationIndicator'>
            {Array.from({length: pages}, (_, index) => (
                <button
                    key={index}
                    type='button'
                    id={`PaginationIndicator${index}`}
                    disabled={disabled}
                    className={classNames('indicatorDot', {active: activePage === index, disabled})}
                    onClick={() => onClick(index)}
                    aria-current={activePage === index ? 'step' : undefined}
                    aria-label={formatMessage({
                        id: 'renderer.components.carousel.page',
                        defaultMessage: 'Slide {number} of {total}',
                    }, {number: index + 1, total: pages})}
                >
                    <span className='dot'/>
                </button>
            ))}
        </div>
    );
}

export default CarouselPaginationIndicator;
