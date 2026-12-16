// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import ru from 'i18n/ru.json';
import {renderWithContext, screen, userEvent} from 'tests/react_testing_utils';

import PasswordInput from './password_input';

jest.unmock('react-intl');

test.each([
    {locale: 'en', intlMessages: {}, reveal: 'Show password', conceal: 'Hide password'},
    {locale: 'ru', intlMessages: ru, reveal: 'Показать пароль', conceal: 'Скрыть пароль'},
])('password control announces both actions in $locale', async ({locale, intlMessages, reveal, conceal}) => {
    renderWithContext(
        <PasswordInput
            value='example'
            onChange={jest.fn()}
        />,
        {},
        {locale, intlMessages},
    );

    const toggle = screen.getByRole('button', {name: reveal});
    await userEvent.click(toggle);
    expect(toggle).toHaveAccessibleName(conceal);
    await userEvent.click(toggle);
    expect(toggle).toHaveAccessibleName(reveal);
});
