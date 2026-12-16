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

describe('UserAccountMenu mobile QR login item', () => {
    const user = TestHelper.getUserMock({id: 'user1'});

    const makeState = (enableMobileQRLogin?: string, siteURL?: string) => ({
        entities: {
            general: {
                config: {
                    EnableCustomUserStatuses: 'false',
                    ...(enableMobileQRLogin === undefined ? {} : {EnableMobileQRLogin: enableMobileQRLogin}),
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

    test('is shown when the feature is enabled and SiteURL is configured', async () => {
        renderWithContext(<UserAccountMenu/>, makeState('true', 'https://chat.example.com'));
        await openMenu();

        expect(screen.getByRole('menuitem', {name: 'Sign in on your phone'})).toBeInTheDocument();
    });

    test.each([
        ['false', 'https://chat.example.com'],
        [undefined, 'https://chat.example.com'],
        ['true', ''],
        ['true', '   '],
        ['true', undefined],
    ])('is hidden when EnableMobileQRLogin is %s and SiteURL is %p', async (enableValue, siteURL) => {
        renderWithContext(<UserAccountMenu/>, makeState(enableValue, siteURL));
        await openMenu();

        expect(screen.getByRole('menuitem', {name: /Profile/})).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', {name: 'Sign in on your phone'})).not.toBeInTheDocument();
    });

    test('opens the mobile QR login modal when clicked', async () => {
        renderWithContext(<UserAccountMenu/>, makeState('true', 'https://chat.example.com'));
        await openMenu();

        await userEvent.click(screen.getByRole('menuitem', {name: 'Sign in on your phone'}));

        await waitFor(() => {
            expect(openModal).toHaveBeenCalledWith(expect.objectContaining({modalId: ModalIdentifiers.MOBILE_QR_LOGIN}));
        });
    });
});
