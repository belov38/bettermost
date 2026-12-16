// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type JSX} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {isPopoutWindow} from 'utils/popouts/popout_windows';

export type HelpPage = 'messaging' | 'sending' | 'mentioning' | 'formatting' | 'attaching' | 'commands';

interface Props {
    excludePage?: HelpPage;
}

const HelpLinks = ({excludePage}: Props): JSX.Element => {
    const {locale} = useIntl();
    const basePath = isPopoutWindow() ? '/_popout/help' : '/help';

    const pageUrl = (page?: HelpPage) => `${basePath}${page ? `/${page}` : ''}?locale=${encodeURIComponent(locale)}`;

    return (
        <div className='Help__learn-more'>
            <h2>
                <FormattedMessage
                    id='help.learn_more.title'
                    defaultMessage='Learn more about:'
                />
            </h2>
            <ul>
                {excludePage !== 'messaging' && (
                    <li>
                        <a href={pageUrl()}>
                            <FormattedMessage
                                id='help.link.messaging'
                                defaultMessage='Messaging Basics'
                            />
                        </a>
                    </li>
                )}
                {excludePage !== 'sending' && (
                    <li>
                        <a href={pageUrl('sending')}>
                            <FormattedMessage
                                id='help.link.sending'
                                defaultMessage='Sending Messages'
                            />
                        </a>
                    </li>
                )}
                {excludePage !== 'mentioning' && (
                    <li>
                        <a href={pageUrl('mentioning')}>
                            <FormattedMessage
                                id='help.link.mentioning'
                                defaultMessage='Mentioning Teammates'
                            />
                        </a>
                    </li>
                )}
                {excludePage !== 'formatting' && (
                    <li>
                        <a href={pageUrl('formatting')}>
                            <FormattedMessage
                                id='help.link.formatting'
                                defaultMessage='Formatting Messages Using Markdown'
                            />
                        </a>
                    </li>
                )}
                {excludePage !== 'attaching' && (
                    <li>
                        <a href={pageUrl('attaching')}>
                            <FormattedMessage
                                id='help.link.attaching'
                                defaultMessage='Attaching Files'
                            />
                        </a>
                    </li>
                )}
                {excludePage !== 'commands' && (
                    <li>
                        <a href={pageUrl('commands')}>
                            <FormattedMessage
                                id='help.link.commands'
                                defaultMessage='Executing Commands'
                            />
                        </a>
                    </li>
                )}
            </ul>
        </div>
    );
};

export default HelpLinks;
