// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React from 'react';
import {useIntl} from 'react-intl';

import 'renderer/css/components/Button.scss';
import './CarouselButton.scss';

export enum ButtonDirection {
    NEXT = 'next',
    PREV = 'prev',
}

type CarouselButtonProps = {
    direction: ButtonDirection;
    disabled?: boolean;
    onClick?: () => void;
};

function CarouselButton({
    direction = ButtonDirection.NEXT,
    disabled = false,
    onClick = () => null,
}: CarouselButtonProps) {
    const {formatMessage} = useIntl();
    const handleOnClick = () => {
        onClick();
    };

    return (
        <button
            type='button'
            aria-label={direction === ButtonDirection.PREV ? formatMessage({
                id: 'renderer.components.carousel.previous',
                defaultMessage: 'Previous slide',
            }) : formatMessage({
                id: 'renderer.components.carousel.next',
                defaultMessage: 'Next slide',
            })}
            id={`${direction}CarouselButton`}
            className={classNames(
                'CarouselButton',
                'icon-button icon-button-small',
                {
                    disabled,
                },
            )}
            disabled={disabled}
            onClick={handleOnClick}
        >
            <i className={direction === ButtonDirection.PREV ? 'icon-chevron-left' : 'icon-chevron-right'}/>
        </button>
    );
}

export default CarouselButton;
