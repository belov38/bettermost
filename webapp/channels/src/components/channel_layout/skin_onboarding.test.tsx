// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {Client4} from 'mattermost-redux/client';
import {Preferences} from 'mattermost-redux/constants';

import ru from 'i18n/ru.json';
import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

import SkinOnboarding from './skin_onboarding';

jest.unmock('react-intl');

const marker = {user_id: 'first', category: 'display_settings', name: 'skin_onboarding', value: 'pending'};
const initialState = {
    entities: {
        users: {currentUserId: marker.user_id},
        preferences: {myPreferences: {'display_settings--skin_onboarding': marker}},
    },
};

describe('Skin onboarding', () => {
    const {showModal, close} = HTMLDialogElement.prototype;

    beforeAll(() => {
        HTMLDialogElement.prototype.showModal = function() {
            this.open = true;
        };
        HTMLDialogElement.prototype.close = function() {
            this.open = false;
        };
    });

    afterAll(() => {
        Object.assign(HTMLDialogElement.prototype, {showModal, close});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('offers Slack in the translated picker and saves the chosen appearance only on continue', async () => {
        const save = jest.spyOn(Client4, 'savePreferences').mockResolvedValue({status: 'OK'});
        renderWithContext(<SkinOnboarding/>, initialState, {intlMessages: ru, locale: 'ru'});
        expect(screen.getByRole('dialog', {name: 'Выберите тему'})).toBeVisible();
        await userEvent.click(screen.getByRole('button', {name: 'Все темы'}));
        await userEvent.click(screen.getByRole('button', {name: 'Тёмная'}));
        await userEvent.click(screen.getByRole('button', {name: 'Slack'}));
        expect(screen.getByRole('button', {name: 'Slack', pressed: true})).toBeVisible();
        expect(save).not.toHaveBeenCalled();
        await userEvent.click(screen.getByRole('button', {name: 'Продолжить'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(save).toHaveBeenCalledWith(marker.user_id, [
            {...marker, value: 'done'},
            {user_id: marker.user_id, category: 'theme', name: '', value: JSON.stringify(Preferences.THEMES.slackdark)},
        ]);
    });

    test('refreshes preferences instead of applying a stale choice after a conflict', async () => {
        const save = jest.spyOn(Client4, 'savePreferences').mockRejectedValue({status_code: 409});
        const refresh = jest.spyOn(Client4, 'getMyPreferences').mockImplementation(jest.fn().mockResolvedValue([{...marker, value: 'done'}]));
        renderWithContext(<SkinOnboarding/>, initialState);
        await userEvent.click(screen.getByRole('button', {name: 'Continue'}));
        await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
        expect(save).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    test('keeps a failed reload available without resubmitting the stale choice', async () => {
        const save = jest.spyOn(Client4, 'savePreferences').mockRejectedValue({status_code: 409});
        const refresh = jest.spyOn(Client4, 'getMyPreferences').mockImplementation(jest.fn().
            mockRejectedValueOnce(new Error('offline')).
            mockResolvedValue([{...marker, value: 'done'}]));
        renderWithContext(<SkinOnboarding/>, initialState);
        await userEvent.click(screen.getByRole('button', {name: 'Continue'}));
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
        await userEvent.click(screen.getByRole('button', {name: 'Retry'}));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(save).toHaveBeenCalledTimes(1);
    });
});
