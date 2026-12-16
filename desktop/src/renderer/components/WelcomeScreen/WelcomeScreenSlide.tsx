// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import './WelcomeScreenSlide.scss';

type WelcomeScreenSlideProps = {
    title: string | React.ReactElement;
    subtitle: string | React.ReactElement;
    image: React.ReactNode;
};

const WelcomeScreenSlide = ({
    title,
    subtitle,
    image,
}: WelcomeScreenSlideProps) => (
    <div className='WelcomeScreenSlide'>
        <div
            className='WelcomeScreenSlide__image'
            aria-hidden={true}
        >
            {image}
        </div>
        <h1 className='WelcomeScreenSlide__title'>
            {title}
        </h1>
        <div className='WelcomeScreenSlide__subtitle'>
            {subtitle}
        </div>
    </div>
);

export default WelcomeScreenSlide;
