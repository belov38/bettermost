// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {login} from '@actions/remote/session';
import {Launch, Preferences, Screens, Sso} from '@constants';
import {getAuthenticatedEntryScreen} from '@init/authenticated_route';
import {navigateToScreen} from '@screens/navigation';
import {act, fireEvent, renderWithIntlAndTheme, waitFor} from '@test/intl-test-helper';
import {golosFonts} from '@utils/golos_typography';

import LoginOptions, {type LoginOptionsProps} from './index';

jest.mock('@actions/remote/session', () => ({getUserLoginType: jest.fn(), login: jest.fn()}));
jest.mock('@init/authenticated_route', () => ({getAuthenticatedEntryScreen: jest.fn()}));
jest.mock('@screens/navigation', () => ({navigateToScreen: jest.fn(), navigateBack: jest.fn()}));
jest.mock('@hooks/android_back_handler', () => jest.fn());
jest.mock('@hooks/screen_transition_animation', () => ({useScreenTransitionAnimation: () => ({})}));
jest.mock('@hooks/header', () => ({useDefaultHeaderHeight: () => 44}));

const config = {EnableSignInWithEmail: 'true', EnableSignInWithUsername: 'true'} as ClientConfig;

function render(props: Partial<LoginOptionsProps> = {}, locale = 'ru') {
    return renderWithIntlAndTheme(
        <LoginOptions
            theme={Preferences.THEMES.denim}
            launchType={Launch.Normal}
            config={config}
            license={{} as ClientLicense}
            hasLoginForm={true}
            serverUrl='https://hr.example.invalid:8443/acme/?token=do-not-display#fragment'
            serverDisplayName='Unverified alias'
            ssoOptions={{}}
            {...props}
        />,
        {locale},
    );
}

describe('account sign-in', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('identifies the real server before entering credentials, without disclosing query or fragment', () => {
        const {getByText, getByTestId, queryByText} = render();
        expect(getByText('Вход в аккаунт')).toBeVisible();
        expect(getByText('Почта или логин')).toBeVisible();
        expect(getByTestId('login_options.server_address')).toHaveTextContent('https://hr.example.invalid:8443/acme');
        expect(getByTestId('login_form.username.input')).toHaveStyle({fontFamily: golosFonts.regular.fontFamily});
        expect(queryByText(/Unverified alias|do-not-display|fragment/)).toBeNull();
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('names both fields and the separate password visibility action without exposing the typed value', () => {
        const {getByRole, getByTestId} = render();
        expect(getByTestId('login_form.username.input')).toHaveProp('accessibilityLabel', 'Почта или логин');
        const password = getByTestId('login_form.password.input');
        expect(password).toHaveProp('accessibilityLabel', 'Пароль');
        fireEvent.changeText(password, 'private example');
        expect(password).toHaveProp('secureTextEntry', true);
        fireEvent.press(getByRole('button', {name: 'Показать пароль'}));
        expect(password).toHaveProp('secureTextEntry', false);
        expect(password).toHaveProp('accessibilityLabel', 'Пароль');
        fireEvent.press(getByRole('button', {name: 'Скрыть пароль'}));
        expect(password).toHaveProp('secureTextEntry', true);
    });

    it('never shows a personal sign-in URL as the server identity', () => {
        const {queryByTestId, queryByText} = render({serverUrl: 'https://hr.example.invalid/login/mobile_qr?t=one-time-value'});
        expect(queryByTestId('login_options.server_address')).toBeNull();
        expect(queryByText(/one-time-value/)).toBeNull();
    });

    it('warns before password entry on an HTTP connection without changing login behavior', () => {
        const {getByTestId} = render({serverUrl: 'http://intranet:8065/team'}, 'en');
        expect(getByTestId('login_options.server_address')).toHaveTextContent('http://intranet:8065/team');
        expect(getByTestId('login_options.description.insecure')).toHaveTextContent(/isn’t encrypted/);
        expect(getByTestId('login_form.password.input')).toBeVisible();
    });

    it('uses the organization’s configured sign-in field and only applicable alternatives', () => {
        const {getByText} = render({
            config: {...config, EnableLdap: 'true', LdapLoginFieldName: 'Корпоративное имя пользователя'},
            license: {IsLicensed: 'true', LDAP: 'true'} as ClientLicense,
        });
        expect(getByText('Почта или логин')).toBeVisible();
        expect(getByText('Также подойдёт «Корпоративное имя пользователя».')).toBeVisible();
    });

    it('only offers the configured work identifier when personal email and usernames are disabled', () => {
        const {getByText, queryByText} = render({
            config: {EnableLdap: 'true', LdapLoginFieldName: 'табельный номер'} as ClientConfig,
            license: {IsLicensed: 'true', LDAP: 'true'} as ClientLicense,
        });
        expect(getByText('Рабочий логин')).toBeVisible();
        expect(getByText('Укажите «табельный номер».')).toBeVisible();
        expect(queryByText('Почта или логин')).toBeNull();
    });

    it('keeps both organization sign-in labels readable and routes to the selected provider', () => {
        const primary = 'Войти с рабочей учётной записью';
        const {getByText} = render({
            ssoOptions: {[Sso.SAML]: {enabled: true, text: primary}, [Sso.OFFICE365]: {enabled: true}},
        });
        expect(getByText(primary).props.numberOfLines).toBe(0);
        expect(getByText('Microsoft Entra ID')).toBeVisible();
        fireEvent.press(getByText(primary));
        expect(navigateToScreen).toHaveBeenCalledWith(Screens.SSO, expect.objectContaining({ssoType: Sso.SAML}));
    });

    it('shows the actual endpoint when only organizational sign-in methods are enabled', () => {
        const {getByTestId, queryByTestId} = render({
            hasLoginForm: false,
            ssoOptions: {[Sso.GOOGLE]: {enabled: true}, [Sso.OFFICE365]: {enabled: true}},
        });
        expect(getByTestId('login_options.server_address')).toHaveTextContent('https://hr.example.invalid:8443/acme');
        expect(getByTestId('login_options.description.select_option')).toBeVisible();
        expect(queryByTestId('login_form.password.input')).toBeNull();
    });

    it('routes to SELECT_TEAM after password sign-in when the user belongs to zero teams', async () => {
        jest.mocked(login).mockResolvedValueOnce({failed: false});
        jest.mocked(getAuthenticatedEntryScreen).mockResolvedValueOnce(Screens.SELECT_TEAM);

        const {getByTestId} = render({serverUrl: 'https://chat.example.com'}, 'en');
        fireEvent.changeText(getByTestId('login_form.username.input'), 'noteam');
        fireEvent.changeText(getByTestId('login_form.password.input'), 'Password123!');
        await act(async () => {
            fireEvent.press(getByTestId('login_form.signin.button'));
        });

        await waitFor(() => {
            expect(getAuthenticatedEntryScreen).toHaveBeenCalledWith('https://chat.example.com', Screens.HOME);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.SELECT_TEAM, {
                extra: undefined,
                launchError: false,
                launchType: Launch.Normal,
                serverUrl: 'https://chat.example.com',
            }, true);
        });
    });

    it('routes to HOME with launchError when password sign-in sync fails', async () => {
        jest.mocked(login).mockResolvedValueOnce({failed: false, error: new Error('sync failed')});

        const {getByTestId} = render({serverUrl: 'https://chat.example.com'}, 'en');
        fireEvent.changeText(getByTestId('login_form.username.input'), 'noteam');
        fireEvent.changeText(getByTestId('login_form.password.input'), 'Password123!');
        await act(async () => {
            fireEvent.press(getByTestId('login_form.signin.button'));
        });

        await waitFor(() => {
            expect(getAuthenticatedEntryScreen).not.toHaveBeenCalled();
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.HOME, {
                extra: undefined,
                launchError: true,
                launchType: Launch.Normal,
                serverUrl: 'https://chat.example.com',
            }, true);
        });
    });
});
