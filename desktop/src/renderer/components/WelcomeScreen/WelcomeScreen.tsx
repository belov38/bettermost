// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useState, useEffect, useMemo} from 'react';
import {FormattedMessage} from 'react-intl';

import {MODAL_TRANSITION_TIMEOUT} from 'common/utils/constants';
import Carousel from 'renderer/components/Carousel';
import Header from 'renderer/components/Header';
import BackgroundImage from 'renderer/components/Images/background';
import CallsImage from 'renderer/components/Images/calls';
import CollaborateImage from 'renderer/components/Images/collaborate';
import ThreadsEmptyImage from 'renderer/components/Images/threads-empty';
import ToolsImage from 'renderer/components/Images/tools';
import WelcomeScreenSlide from 'renderer/components/WelcomeScreen/WelcomeScreenSlide';

import 'renderer/css/components/Button.scss';
import './WelcomeScreen.scss';
import 'renderer/components/LoadingScreen/LoadingScreen.scss';

type WelcomeScreenProps = {
    onGetStarted?: () => void;
};

function WelcomeScreen({
    onGetStarted = () => null,
}: WelcomeScreenProps) {
    const [transition, setTransition] = useState<'outToLeft'>();
    const [showContent, setShowContent] = useState(false);

    useEffect(() => {
        setShowContent(true);
    }, []);

    const slides = useMemo(() => [
        {
            key: 'welcome',
            title: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.welcome.title'
                    defaultMessage='Welcome'
                />
            ),
            subtitle: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.welcome.subtitle'
                    defaultMessage='Discuss projects with colleagues, share files and ask AI agents to help with everyday work.'
                />
            ),
            image: (
                <ThreadsEmptyImage/>
            ),
        },
        {
            key: 'Collaborate in real-time',
            title: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.collaborate.title'
                    defaultMessage='Collaborate in real time'
                />
            ),
            subtitle: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.collaborate.subtitle'
                    defaultMessage='Keep messages, documents and decisions together in a channel for each project.'
                />
            ),
            image: (
                <CollaborateImage/>
            ),
        },
        {
            key: 'calls',
            title: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.calls.title'
                    defaultMessage='Start secure calls instantly'
                />
            ),
            subtitle: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.calls.subtitle'
                    defaultMessage='Start a call from a conversation and share your screen to review a document together.'
                />
            ),
            image: (
                <CallsImage/>
            ),
        },
        {
            key: 'integrate',
            title: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.integrate.title'
                    defaultMessage='Integrate with your systems'
                />
            ),
            subtitle: (
                <FormattedMessage
                    id='renderer.components.welcomeScreen.slides.integrate.subtitle'
                    defaultMessage='Where enabled, ask an AI agent to compare invoices or summarize a meeting using a file or connected service.'
                />
            ),
            image: (
                <ToolsImage/>
            ),
        },
    ], []);

    const handleOnGetStartedClick = () => {
        if (transition) {
            return;
        }
        setTransition('outToLeft');

        setTimeout(() => {
            onGetStarted();
        }, MODAL_TRANSITION_TIMEOUT);
    };

    return (
        <div
            className='LoadingScreen WelcomeScreen'
        >
            <BackgroundImage/>
            <Header/>
            {showContent && (
                <div className={classNames('WelcomeScreen__body', transition)}>
                    <div className='WelcomeScreen__content'>
                        <Carousel
                            slides={slides.map(({key, title, subtitle, image}) => ({
                                key,
                                content: (
                                    <WelcomeScreenSlide
                                        key={key}
                                        title={title}
                                        subtitle={subtitle}
                                        image={image}
                                    />
                                ),
                            }))}
                        />
                        <button
                            id='getStartedWelcomeScreen'
                            type='button'
                            autoFocus={true}
                            disabled={Boolean(transition)}
                            className={classNames(
                                'WelcomeScreen__button',
                                'primary-button primary-medium-button',
                            )}
                            onClick={handleOnGetStartedClick}
                        >
                            <FormattedMessage
                                id='renderer.components.welcomeScreen.button.getStarted'
                                defaultMessage='Connect to a server'
                            />
                        </button>
                        <p className='WelcomeScreen__hint'>
                            <FormattedMessage
                                id='renderer.components.welcomeScreen.addressHint'
                                defaultMessage='You will need the Bettermost address your team uses.'
                            />
                        </p>
                    </div>
                </div>
            )}
            <div className='WelcomeScreen__footer'/>
        </div>
    );
}

export default WelcomeScreen;
