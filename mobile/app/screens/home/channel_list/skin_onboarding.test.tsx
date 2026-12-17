// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, screen, waitFor} from '@testing-library/react-native';
import React from 'react';

import {fetchMyPreferences, savePreference} from '@actions/remote/preference';
import {Preferences} from '@constants';
import {renderWithIntl} from '@test/intl-test-helper';

import {SkinOnboarding} from './skin_onboarding';

jest.mock('@actions/remote/preference', () => ({savePreference: jest.fn(), fetchMyPreferences: jest.fn()}));

const props = {userId: 'new', pending: 1, themes: 0, allowed: Object.keys(Preferences.THEMES), custom: true};
const done = {user_id: 'new', category: 'display_settings', name: 'skin_onboarding', value: 'done'};

describe('Skin onboarding', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(savePreference).mockResolvedValue({preferences: []});
        jest.mocked(fetchMyPreferences).mockResolvedValue({preferences: [done]});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('does not interrupt a returning user or an account with an existing theme', () => {
        const {rerender} = renderWithIntl(
            <SkinOnboarding
                {...props}
                pending={0}
            />,
        );
        expect(screen.queryByText('Choose your look')).toBeNull();
        rerender(
            <SkinOnboarding
                {...props}
                themes={1}
            />,
        );
        expect(screen.queryByText('Choose your look')).toBeNull();
    });

    it('keeps the choice after an error and retries without saving intermediate previews', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
        jest.mocked(savePreference).mockResolvedValueOnce({error: new Error('offline')});
        renderWithIntl(<SkinOnboarding {...props}/>);
        fireEvent.press(screen.getByText('Telegram'));
        fireEvent.press(screen.getByText('Dark'));
        expect(savePreference).not.toHaveBeenCalled();
        fireEvent.press(screen.getByText('Continue'));
        expect(await screen.findByText(/Could not save/)).toBeTruthy();
        fireEvent.press(screen.getByText('Skip'));
        expect(savePreference).toHaveBeenCalledTimes(1);
        now.mockReturnValue(2000);
        fireEvent.press(screen.getByText('Continue'));
        await waitFor(() => expect(screen.queryByText('Continue')).toBeNull());
        expect(savePreference).toHaveBeenLastCalledWith(expect.anything(), [done, {user_id: 'new', category: 'theme', name: '', value: JSON.stringify(Preferences.THEMES.telegramdark)}]);
    });

    it('reloads the winning theme after another session completes onboarding', async () => {
        jest.mocked(savePreference).mockResolvedValueOnce({error: {status_code: 409}});
        renderWithIntl(<SkinOnboarding {...props}/>);
        fireEvent.press(screen.getByText('All themes'));
        fireEvent.press(screen.getByText('Slack'));
        fireEvent.press(screen.getByText('Continue'));
        await waitFor(() => expect(screen.queryByText('Continue')).toBeNull());
        expect(fetchMyPreferences).toHaveBeenCalledTimes(1);
        expect(savePreference).toHaveBeenCalledTimes(1);
    });

    it('retries only the reload if the connection drops after a conflict', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
        jest.mocked(savePreference).mockResolvedValueOnce({error: {status_code: 409}});
        jest.mocked(fetchMyPreferences).mockResolvedValueOnce({error: new Error('offline')});
        renderWithIntl(<SkinOnboarding {...props}/>);
        fireEvent.press(screen.getByText('Continue'));
        expect(await screen.findByText(/Could not load/)).toBeTruthy();
        now.mockReturnValue(2000);
        fireEvent.press(screen.getByText('Retry'));
        await waitFor(() => expect(screen.queryByText('Choose your look')).toBeNull());
        expect(fetchMyPreferences).toHaveBeenCalledTimes(2);
        expect(savePreference).toHaveBeenCalledTimes(1);
    });

    it('skips without writing a theme', async () => {
        renderWithIntl(<SkinOnboarding {...props}/>);
        fireEvent.press(screen.getByText('Skip'));
        await waitFor(() => expect(screen.queryByText('Skip')).toBeNull());
        expect(savePreference).toHaveBeenCalledWith(expect.anything(), [done]);
    });
});
