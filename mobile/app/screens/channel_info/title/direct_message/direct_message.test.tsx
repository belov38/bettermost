// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {renderWithIntlAndTheme} from '@test/intl-test-helper';
import TestHelper from '@test/test_helper';

import DirectMessage from './direct_message';

describe('Direct message bot description', () => {
    const factoryDescription = 'Bettermost Native AI Agent';

    it.each([
        {locale: 'ru', username: 'bettermost-agent', description: factoryDescription, expected: 'Встроенный AI-агент Bettermost'},
        {locale: 'en', username: 'bettermost-agent', description: factoryDescription, expected: factoryDescription},
        {locale: 'ru', username: 'bettermost-agent', description: 'My custom agent', expected: 'My custom agent'},
        {locale: 'ru', username: 'another-bot', description: factoryDescription, expected: factoryDescription},
    ])('should show "$expected" for @$username in $locale', ({locale, username, description, expected}) => {
        const user = TestHelper.fakeUserModel({isBot: true, username, props: {bot_description: description}});
        const {getByTestId} = renderWithIntlAndTheme(
            <DirectMessage
                user={user}
                displayName='Custom name'
                hideGuestTags={false}
            />,
            {locale},
        );

        expect(getByTestId(`channel_info.title.direct_message.${user.id}.display_name`)).toHaveTextContent('Custom name', {exact: true});
        expect(getByTestId(`channel_info.title.direct_message.${user.id}.bot_description`)).toHaveTextContent(expected, {exact: true});
    });
});
