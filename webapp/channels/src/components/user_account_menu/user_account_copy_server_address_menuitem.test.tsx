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

describe('UserAccountMenu copy server address item', () => {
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

        expect(screen.getByRole('menuitem', {name: 'Copy server address'})).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', {name: 'Sign in on your phone'})).not.toBeInTheDocument();
    });

    test.each([
        [''],
        ['   '],
        [undefined],
    ])('is hidden when SiteURL is %p', async (siteURL) => {
        renderWithContext(<UserAccountMenu/>, makeState(siteURL));
        await openMenu();

        expect(screen.getByRole('menuitem', {name: /Profile/})).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', {name: 'Copy server address'})).not.toBeInTheDocument();
    });

    test('copies only the canonical server address and never opens a QR code', async () => {
        const userActions = userEvent.setup();
        renderWithContext(<UserAccountMenu/>, makeState('https://chat.example.com/work/?t=private#profile', 'true'));
        await userActions.click(screen.getByRole('button', {name: "User's account menu"}));
        const write = jest.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

        expect(screen.queryByText(/Share server QR/)).not.toBeInTheDocument();
        await userActions.click(screen.getByRole('menuitem', {name: 'Copy server address'}));

        await waitFor(() => {
            expect(write).toHaveBeenCalledWith('https://chat.example.com/work');
            expect(openModal).toHaveBeenCalledWith(expect.objectContaining({
                modalId: ModalIdentifiers.INFO_TOAST,
                dialogProps: expect.objectContaining({content: {message: 'Server address copied'}}),
            }));
        });
        expect(openModal).toHaveBeenCalledTimes(1);
        write.mockRestore();
    });
});
