// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {fireEvent, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

import type {GlobalState} from 'types/store';

import ServerQRModal, {buildServerOnboardingUrls, buildServerQREmbedHtml} from './server_qr_modal';

describe('ServerQRModal helpers', () => {
    test('buildServerOnboardingUrls handles bare hosts, trailing slashes, and subpaths', () => {
        expect(buildServerOnboardingUrls('https://chat.example.com/')).toEqual({
            normalizedSiteUrl: 'https://chat.example.com',
            landingUrl: 'https://chat.example.com/landing',
            appUrl: 'bettermost://chat.example.com',
        });

        expect(buildServerOnboardingUrls('https://chat.example.com/mm/')).toEqual({
            normalizedSiteUrl: 'https://chat.example.com/mm',
            landingUrl: 'https://chat.example.com/mm/landing',
            appUrl: 'bettermost://chat.example.com/mm',
        });

        expect(buildServerOnboardingUrls('')).toBeNull();
        expect(buildServerOnboardingUrls('ftp://chat.example.com')).toBeNull();
    });

    test('buildServerQREmbedHtml escapes alt text and uses canonical server_qr URLs', () => {
        expect(buildServerQREmbedHtml('https://chat.example.com/', 'landing', 'Join "Acme" & Co')).toBe(
            '<a href="https://chat.example.com/landing"><img src="https://chat.example.com/api/v4/server_qr" alt="Join &quot;Acme&quot; &amp; Co" width="200" height="200" /></a>',
        );

        expect(buildServerQREmbedHtml('https://chat.example.com/mm', 'app', 'Join Acme')).toBe(
            '<a href="bettermost://chat.example.com/mm"><img src="https://chat.example.com/mm/api/v4/server_qr?mode=app" alt="Join Acme" width="200" height="200" /></a>',
        );
    });
});

describe('ServerQRModal', () => {
    const writeText = jest.fn(() => Promise.resolve());

    beforeEach(() => {
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
        writeText.mockClear();
    });

    const makeState = (siteURL = 'https://chat.example.com', siteName = 'Acme Chat') => ({
        entities: {
            general: {
                config: {
                    SiteURL: siteURL,
                    SiteName: siteName,
                },
            },
        },
    }) as unknown as GlobalState;

    test('displays universal landing QR by default and switches to direct app link', async () => {
        renderWithContext(<ServerQRModal/>, makeState('https://chat.example.com/mm/'));

        expect(screen.getByText('Share server QR code')).toBeInTheDocument();
        expect(screen.getByTestId('ServerQRModal__urlPreview')).toHaveTextContent('https://chat.example.com/mm/landing');

        const qrImage = screen.getByRole('img', {name: 'QR code to add this Bettermost server'});
        expect(qrImage.getAttribute('src')).toContain('/api/v4/server_qr?mode=landing&format=png');

        const downloadLink = screen.getByTestId('ServerQRModal__downloadPng');
        expect(downloadLink).toHaveAttribute('download', 'server-qr-landing.png');
        expect(downloadLink.getAttribute('href')).toContain('/api/v4/server_qr?mode=landing&format=png');

        await userEvent.click(screen.getByTestId('ServerQRModal__copyLink'));
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith('https://chat.example.com/mm/landing');
        });

        await userEvent.click(screen.getByTestId('ServerQRModal__copyEmbed'));
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(
                '<a href="https://chat.example.com/mm/landing"><img src="https://chat.example.com/mm/api/v4/server_qr" alt="Join Acme Chat" width="200" height="200" /></a>',
            );
        });

        await userEvent.click(screen.getByLabelText(/Direct app link/));

        expect(screen.getByTestId('ServerQRModal__urlPreview')).toHaveTextContent('bettermost://chat.example.com/mm');
        const appImage = screen.getByRole('img', {name: 'QR code to add this Bettermost server'});
        expect(appImage.getAttribute('src')).toContain('/api/v4/server_qr?mode=app&format=png');
        expect(screen.getByTestId('ServerQRModal__downloadPng')).toHaveAttribute('download', 'server-qr-app.png');
    });

    test('supports Team Invite QR scope and switching to Server QR tab', async () => {
        renderWithContext(
            <ServerQRModal
                teamId='team123'
                teamDisplayName='Engineering'
                inviteUrl='https://chat.example.com/signup_user_complete/?id=inv1'
            />,
            makeState(),
        );

        expect(screen.getByText('Invite QR code for Engineering')).toBeInTheDocument();
        expect(screen.getByTestId('ServerQRModal__urlPreview')).toHaveTextContent('https://chat.example.com/signup_user_complete/?id=inv1');
        expect(screen.getByRole('img', {name: 'QR code to join this team'}).getAttribute('src')).toContain('/api/v4/teams/team123/invite_qr?format=png');
        expect(screen.getByTestId('ServerQRModal__downloadPng')).toHaveAttribute('download', 'team-invite-qr.png');
        expect(screen.queryByTestId('ServerQRModal__copyEmbed')).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole('tab', {name: 'Server QR'}));

        expect(screen.getByText('Share server QR code')).toBeInTheDocument();
        expect(screen.getByTestId('ServerQRModal__copyEmbed')).toBeInTheDocument();
        expect(screen.getByRole('img', {name: 'QR code to add this Bettermost server'}).getAttribute('src')).toContain('/api/v4/server_qr?mode=landing&format=png');
    });

    test('shows error message when SiteURL is missing or image fails to load', () => {
        const {unmount} = renderWithContext(<ServerQRModal/>, makeState(''));
        expect(screen.getByRole('alert')).toHaveTextContent(/SiteURL/i);
        unmount();

        renderWithContext(<ServerQRModal/>, makeState());
        fireEvent.error(screen.getByRole('img', {name: 'QR code to add this Bettermost server'}));
        expect(screen.getByRole('alert')).toHaveTextContent(/couldn't load/i);
    });
});
