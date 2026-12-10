// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {openModal} from 'actions/views/modals';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';
import {ModalIdentifiers} from 'utils/constants';
import {TestHelper} from 'utils/test_helper';

import type {GlobalState} from 'types/store';

import UserAccountMenu from './index';

jest.mock('actions/views/modals', () => ({
    openModal: jest.fn(() => ({type: 'MOCK_OPEN_MODAL'})),
}));

describe('UserAccountMenu share server QR item', () => {
    const user = TestHelper.getUserMock({id: 'user1'});

    const makeState = (siteURL?: string, enableMobileQRLogin = 'false') => ({
        entities: {
            general: {
                config: {
                    EnableCustomUserStatuses: 'false',
                    EnableMobileQRLogin: enableMobileQRLogin,
                    ...(siteURL === undefined ? {} : {SiteURL: siteURL}),
                },
            },
            users: {
                currentUserId: user.id,
                profiles: {[user.id]: user},
                statuses: {[user.id]: 'online'},
            },
        },
    }) as unknown as GlobalState;

    afterEach(() => {
        jest.clearAllMocks();
    });

    const openMenu = async () => {
        await userEvent.click(screen.getByRole('button', {name: "User's account menu"}));
    };

    test('is shown when SiteURL is configured even when personal mobile QR login is disabled', async () => {
        renderWithContext(<UserAccountMenu/>, makeState('https://chat.example.com', 'false'));
        await openMenu();

        expect(screen.getByRole('menuitem', {name: 'Share server QR'})).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', {name: 'Sign in on mobile'})).not.toBeInTheDocument();
    });

    test.each([
        [''],
        ['   '],
        [undefined],
    ])('is hidden when SiteURL is %p', async (siteURL) => {
        renderWithContext(<UserAccountMenu/>, makeState(siteURL));
        await openMenu();

        expect(screen.getByRole('menuitem', {name: /Profile/})).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', {name: 'Share server QR'})).not.toBeInTheDocument();
    });

    test('opens the server QR modal when clicked', async () => {
        renderWithContext(<UserAccountMenu/>, makeState('https://chat.example.com'));
        await openMenu();

        await userEvent.click(screen.getByRole('menuitem', {name: 'Share server QR'}));

        await waitFor(() => {
            expect(openModal).toHaveBeenCalledWith(expect.objectContaining({modalId: ModalIdentifiers.SERVER_QR}));
        });
    });
});
