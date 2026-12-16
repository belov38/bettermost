// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {StyleSheet} from 'react-native';

import {getTranslations} from '@i18n';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import TutorialLongPress from './long_press';
import TutorialSwipeLeft from './swipe_left';

describe.each([
    {id: 'server.tutorial.swipe', Tutorial: TutorialSwipeLeft},
    {id: 'user.tutorial.long_press', Tutorial: TutorialLongPress},
])('$id', ({id, Tutorial}) => {
    it.each(['en', 'ru'])('should let the bubble grow to fit the full %s hint', (locale) => {
        const message = getTranslations(locale)[id];
        const {getByTestId, getByText} = renderWithIntlAndTheme(<Tutorial message={message}/>, {locale});
        const text = getByText(message);
        const bubble = StyleSheet.flatten(getByTestId('tutorial_highlight.content').props.style);

        expect(text.props.numberOfLines).toBeUndefined();
        expect(bubble.height).toBeUndefined();
        expect(bubble.maxHeight).toBeUndefined();
        expect(bubble.width).toMatch(/%$/);
        expect(bubble.maxWidth).toBeGreaterThan(0);
    });
});
