// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import {login} from '@actions/remote/session';
import {Launch, Preferences, Screens} from '@constants';
import {getAuthenticatedEntryScreen} from '@init/authenticated_route';
import {navigateToScreen} from '@screens/navigation';
import {renderWithIntl} from '@test/intl-test-helper';

import MfaScreen from './index';

jest.mock('@actions/remote/session', () => ({login: jest.fn()}));
jest.mock('@hooks/android_back_handler', () => jest.fn());
jest.mock('@hooks/screen_transition_animation', () => ({useScreenTransitionAnimation: jest.fn(() => ({}))}));
jest.mock('@init/authenticated_route', () => ({getAuthenticatedEntryScreen: jest.fn()}));
jest.mock('@screens/background', () => ({__esModule: true, default: () => null}));
jest.mock('@screens/navigation', () => ({navigateBack: jest.fn(), navigateToScreen: jest.fn()}));
jest.mock('./shield', () => ({__esModule: true, default: () => null}));

describe('MFA screen post-login routing', () => {
    const baseProps = {
        config: {} as Partial<ClientConfig>,
        launchError: false,
        launchType: Launch.Normal,
        license: {} as Partial<ClientLicense>,
        loginId: 'user@example.com',
        password: 'password',
        serverDisplayName: 'Server',
        serverUrl: 'https://example.com',
        theme: Preferences.THEMES.denim,
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('routes to SELECT_TEAM when login succeeds and the user has no teams', async () => {
        jest.mocked(login).mockResolvedValueOnce({failed: false});
        jest.mocked(getAuthenticatedEntryScreen).mockResolvedValueOnce(Screens.SELECT_TEAM);

        const {getByTestId} = renderWithIntl(<MfaScreen {...baseProps}/>);
        fireEvent.changeText(getByTestId('login_mfa.input'), '123456');
        await act(async () => {
            fireEvent.press(getByTestId('login_mfa.submit'));
        });

        await waitFor(() => {
            expect(getAuthenticatedEntryScreen).toHaveBeenCalledWith(baseProps.serverUrl, Screens.HOME);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.SELECT_TEAM, {
                extra: undefined,
                launchError: false,
                launchType: Launch.Normal,
                serverUrl: baseProps.serverUrl,
            }, true);
        });
    });

    it('routes to HOME when login succeeds and the user has teams', async () => {
        jest.mocked(login).mockResolvedValueOnce({failed: false});
        jest.mocked(getAuthenticatedEntryScreen).mockResolvedValueOnce(Screens.HOME);

        const {getByTestId} = renderWithIntl(<MfaScreen {...baseProps}/>);
        fireEvent.changeText(getByTestId('login_mfa.input'), '123456');
        await act(async () => {
            fireEvent.press(getByTestId('login_mfa.submit'));
        });

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.HOME, {
                extra: undefined,
                launchError: false,
                launchType: Launch.Normal,
                serverUrl: baseProps.serverUrl,
            }, true);
        });
    });

    it('routes to HOME without checking team count when post-login sync reported an error', async () => {
        jest.mocked(login).mockResolvedValueOnce({failed: false, error: new Error('network error')});

        const {getByTestId} = renderWithIntl(<MfaScreen {...baseProps}/>);
        fireEvent.changeText(getByTestId('login_mfa.input'), '123456');
        await act(async () => {
            fireEvent.press(getByTestId('login_mfa.submit'));
        });

        await waitFor(() => {
            expect(getAuthenticatedEntryScreen).not.toHaveBeenCalled();
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.HOME, {
                extra: undefined,
                launchError: true,
                launchType: Launch.Normal,
                serverUrl: baseProps.serverUrl,
            }, true);
        });
    });
});
