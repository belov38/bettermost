// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import type {ComponentProps} from 'react';

import {Preferences} from 'mattermost-redux/constants';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

import UserSettingsTheme from './user_settings_theme';

jest.mock('utils/utils', () => ({
    applyTheme: jest.fn(),
    toTitleCase: jest.fn(),
    a11yFocus: jest.fn(),
}));

describe('components/user_settings/display/user_settings_theme/user_settings_theme', () => {
    const requiredProps: ComponentProps<typeof UserSettingsTheme> = {
        theme: Preferences.THEMES.denim,
        currentTeamId: 'teamId',
        selected: false,
        updateSection: jest.fn(),
        setRequireConfirm: jest.fn(),
        actions: {
            saveTheme: jest.fn().mockResolvedValue({data: []}),
            openModal: jest.fn(),
        },
        allowCustomThemes: true,
        showAllTeamsCheckbox: true,
        applyToAllTeams: true,
        areAllSectionsInactive: false,
    };

    it('uses the latest saved theme for confirmation after reopening', async () => {
        const props = {...requiredProps, selected: true, setRequireConfirm: jest.fn()};
        const {rerender} = renderWithContext(<UserSettingsTheme {...props}/>);
        const remote = {...props, theme: Preferences.THEMES.onyx};
        rerender(
            <UserSettingsTheme
                {...remote}
                selected={false}
            />,
        );
        rerender(<UserSettingsTheme {...remote}/>);
        await userEvent.click(screen.getByRole('button', {name: /Denim$/}));
        expect(props.setRequireConfirm).toHaveBeenLastCalledWith(true);
    });

    it('shows the native Mattermost sizes and updates the editor when switching to Slack', async () => {
        renderWithContext(
            <UserSettingsTheme
                {...requiredProps}
                selected={true}
                theme={Preferences.THEMES.mattermostlight}
            />,
        );

        expect(screen.getByRole('button', {name: 'Mattermost Light', pressed: true})).toBeVisible();
        await userEvent.click(screen.getByText('Customize skin · Mattermost'));
        expect(screen.getByRole('slider', {name: /Message text/})).toHaveValue('14');
        expect(screen.getByRole('slider', {name: /Composer text/})).toHaveValue('14');

        await userEvent.click(screen.getByRole('button', {name: 'Slack Dark'}));
        expect(screen.getByRole('button', {name: 'Slack Dark', pressed: true})).toBeVisible();
        expect(screen.getByText('Customize skin · Slack')).toBeVisible();
        expect(screen.getByRole('slider', {name: /Message text/})).toHaveValue('15');
    });

    it('keeps team overrides and the editor open if the global write fails', async () => {
        const actions = {
            ...requiredProps.actions,
            saveTheme: jest.fn().mockResolvedValue({error: new Error('rejected')}),
        };
        const updateSection = jest.fn();
        renderWithContext(
            <UserSettingsTheme
                {...requiredProps}
                selected={true}
                actions={actions}
                updateSection={updateSection}
            />,
        );
        await userEvent.click(screen.getByText('Save'));
        expect(await screen.findByText('Could not apply the theme. Please try again.')).toBeVisible();
        expect(updateSection).not.toHaveBeenCalled();
        expect(screen.getByText('Save')).toBeEnabled();
    });

    it('locks the theme and team scope until saving completes', async () => {
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const actions = {
            ...requiredProps.actions,
            saveTheme: jest.fn(async () => {
                await pending;
                return {data: []};
            }),
        };
        renderWithContext(
            <UserSettingsTheme
                {...requiredProps}
                selected={true}
                actions={actions}
            />,
        );
        await userEvent.click(screen.getByText('Save'));
        const onyx = screen.getByRole('button', {name: /Onyx$/});
        expect(onyx).toBeDisabled();
        expect(screen.getByRole('checkbox')).toBeDisabled();
        finish();
        await waitFor(() => expect(onyx).toBeEnabled());
    });

    it('names teams with newer overrides and clears the apply-to-all checkbox', async () => {
        const actions = {
            ...requiredProps.actions,
            saveTheme: jest.fn().mockResolvedValue({data: ['Design', 'Support']}),
        };
        const updateSection = jest.fn();
        renderWithContext(
            <UserSettingsTheme
                {...requiredProps}
                selected={true}
                actions={actions}
                updateSection={updateSection}
            />,
        );
        await userEvent.click(screen.getByText('Save'));
        expect(await screen.findByText(/Design, Support/)).toBeVisible();
        expect(screen.getByRole('checkbox')).not.toBeChecked();
        expect(updateSection).not.toHaveBeenCalled();
    });

    it('offers a team-only save above the atomic override limit', async () => {
        const actions = {...requiredProps.actions, saveTheme: jest.fn().mockResolvedValue({data: []})};
        renderWithContext(
            <UserSettingsTheme
                {...requiredProps}
                actions={actions}
                selected={true}
                exceedsThemeLimit={true}
                applyToAllTeams={false}
            />,
        );
        expect(screen.getByRole('checkbox')).toBeDisabled();
        expect(screen.getByText(/more than 100 team themes/)).toBeVisible();
        await userEvent.click(screen.getByText('Save'));
        expect(actions.saveTheme).toHaveBeenCalledWith('teamId', expect.anything(), false);
    });

    it('should saveTheme', async () => {
        const props = {
            ...requiredProps,
            selected: true,
        };

        renderWithContext(
            <UserSettingsTheme {...props}/>,
        );

        // Click the Save button to trigger submitTheme
        const saveButton = screen.getByText('Save');
        await userEvent.click(saveButton);

        await waitFor(() => {
            expect(requiredProps.setRequireConfirm).toHaveBeenCalledWith(false);
        });

        expect(requiredProps.updateSection).toHaveBeenCalledWith('');
        expect(requiredProps.actions.saveTheme).toHaveBeenCalled();
    });

    it('should show premade themes when custom themes are disabled', () => {
        const props = {
            ...requiredProps,
            selected: true,
            allowCustomThemes: false,
        };

        renderWithContext(
            <UserSettingsTheme {...props}/>,
        );

        // Premade theme chooser should still be rendered
        expect(screen.getByText('Save')).toBeInTheDocument();
        expect(screen.queryByLabelText('Premade Themes')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Custom Theme')).not.toBeInTheDocument();

        // The premade themes should be visible (theme thumbnails are rendered)
        const premadeThemes = document.querySelectorAll('.premade-themes');
        expect(premadeThemes.length).toBeGreaterThan(0);
    });

    it('should switch between premade and custom theme radios', async () => {
        const props = {
            ...requiredProps,
            selected: true,
        };

        renderWithContext(
            <UserSettingsTheme {...props}/>,
        );

        const premadeRadio = screen.getByLabelText('Premade Themes');
        const customRadio = screen.getByLabelText('Custom Theme');

        expect(premadeRadio).toBeChecked();
        expect(customRadio).not.toBeChecked();
        expect(document.querySelectorAll('.premade-themes').length).toBeGreaterThan(0);

        await userEvent.click(customRadio);

        expect(customRadio).toBeChecked();
        expect(premadeRadio).not.toBeChecked();
        expect(document.getElementById('customThemesSection')).toBeInTheDocument();
        expect(document.querySelectorAll('.premade-themes').length).toBe(0);

        await userEvent.click(premadeRadio);

        expect(premadeRadio).toBeChecked();
        expect(document.querySelectorAll('.premade-themes').length).toBeGreaterThan(0);
    });

    it('requests an atomic global save when applyToAllTeams is enabled', async () => {
        const props = {
            ...requiredProps,
            selected: true,
            actions: {
                saveTheme: jest.fn().mockResolvedValue({data: []}),
                openModal: jest.fn(),
            },
        };

        renderWithContext(
            <UserSettingsTheme {...props}/>,
        );

        // The applyToAllTeams checkbox should be checked by default (from props)
        const checkbox = screen.getByRole('checkbox');
        expect(checkbox).toBeChecked();

        // Click Save to trigger submitTheme
        const saveButton = screen.getByText('Save');
        await userEvent.click(saveButton);

        await waitFor(() => {
            expect(props.actions.saveTheme).toHaveBeenCalledWith('', expect.anything(), true);
        });
    });
});
