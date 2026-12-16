// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {Preferences} from 'mattermost-redux/constants';

import CustomThemeChooser from 'components/user_settings/display/user_settings_theme/custom_theme_chooser/custom_theme_chooser';

import {fireEvent, renderWithContext, screen, userEvent} from 'tests/react_testing_utils';

describe('components/user_settings/display/CustomThemeChooser', () => {
    const baseProps = {
        theme: Preferences.THEMES.denim,
        updateTheme: jest.fn(),
    };

    it('does not mutate the catalog when a preset is pasted as a custom theme', () => {
        const updateTheme = jest.fn();
        const {container} = renderWithContext(
            <CustomThemeChooser
                {...baseProps}
                updateTheme={updateTheme}
            />,
        );
        fireEvent.paste(container.querySelector('textarea')!, {clipboardData: {getData: () => '{"type":"TelegramLight"}'}});
        expect(updateTheme).toHaveBeenCalledWith(expect.objectContaining({type: 'custom'}));
        expect(Preferences.THEMES.telegramlight.type).toBe('TelegramLight');
    });

    it('should create a custom theme when the code theme changes', async () => {
        renderWithContext(
            <CustomThemeChooser {...baseProps}/>,
        );

        const codeThemeSelect = screen.getByRole('combobox', {name: 'Code Theme'});
        await userEvent.selectOptions(codeThemeSelect, 'monokai');

        expect(baseProps.updateTheme).toHaveBeenCalledTimes(1);
        expect(baseProps.updateTheme).toHaveBeenCalledWith({
            ...baseProps.theme,
            type: 'custom',
            codeTheme: 'monokai',
        });
    });
});
