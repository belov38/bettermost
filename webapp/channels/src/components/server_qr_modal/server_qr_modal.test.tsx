// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {act, fireEvent, renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

import type {GlobalState} from 'types/store';

import ServerQRModal, {buildCanonicalTeamInviteUrl, buildServerOnboardingUrls, buildServerQREmbedHtml} from './server_qr_modal';

describe('ServerQRModal helpers', () => {
    test('buildServerOnboardingUrls handles bare hosts, trailing slashes, subpaths, and rejects userinfo', () => {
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

        expect(buildServerOnboardingUrls('https://chat.example.com/org%2Fchat/')).toEqual({
            normalizedSiteUrl: 'https://chat.example.com/org%2Fchat',
            landingUrl: 'https://chat.example.com/org%2Fchat/landing',
            appUrl: 'bettermost://chat.example.com/org%2Fchat',
        });

        expect(buildServerOnboardingUrls('')).toBeNull();
        expect(buildServerOnboardingUrls('ftp://chat.example.com')).toBeNull();
        expect(buildServerOnboardingUrls('https://user:pass@chat.example.com')).toBeNull();
        expect(buildServerOnboardingUrls('https://user@chat.example.com')).toBeNull();
        expect(buildServerOnboardingUrls('https://@chat.example.com')).toBeNull();

        expect(buildCanonicalTeamInviteUrl('https://chat.example.com/mm/', 'inv123')).toBe(
            'https://chat.example.com/mm/signup_user_complete/?id=inv123',
        );
        expect(buildCanonicalTeamInviteUrl('https://chat.example.com/org%2Fchat/', 'inv123')).toBe(
            'https://chat.example.com/org%2Fchat/signup_user_complete/?id=inv123',
        );
        expect(buildCanonicalTeamInviteUrl('https://user:pass@chat.example.com', 'inv123')).toBeNull();
        expect(buildCanonicalTeamInviteUrl('https://@chat.example.com', 'inv123')).toBeNull();
        expect(buildCanonicalTeamInviteUrl('https://chat.example.com', '')).toBeNull();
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
            expect(screen.getByTestId('ServerQRModal__copyLink')).toHaveTextContent('Copied');
        });

        await userEvent.click(screen.getByTestId('ServerQRModal__copyEmbed'));
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(
                '<a href="https://chat.example.com/mm/landing"><img src="https://chat.example.com/mm/api/v4/server_qr" alt="Join Acme Chat" width="200" height="200" /></a>',
            );
            expect(screen.getByTestId('ServerQRModal__copyEmbed')).toHaveTextContent('Copied HTML');
        });

        await userEvent.click(screen.getByLabelText(/Direct app link/));

        expect(screen.getByTestId('ServerQRModal__urlPreview')).toHaveTextContent('bettermost://chat.example.com/mm');
        expect(screen.getByTestId('ServerQRModal__copyLink')).toHaveTextContent('Copy link');
        expect(screen.getByTestId('ServerQRModal__copyEmbed')).toHaveTextContent('Copy HTML embed');
        const appImage = screen.getByRole('img', {name: 'QR code to add this Bettermost server'});
        expect(appImage.getAttribute('src')).toContain('/api/v4/server_qr?mode=app&format=png');
        expect(screen.getByTestId('ServerQRModal__downloadPng')).toHaveAttribute('download', 'server-qr-app.png');
    });

    test('does not show Copied while a second clipboard write is still pending', async () => {
        let resolveSecondWrite!: () => void;
        writeText.
            mockResolvedValueOnce(undefined).
            mockImplementationOnce(() => new Promise<void>((resolve) => {
                resolveSecondWrite = resolve;
            }));

        renderWithContext(<ServerQRModal/>, makeState('https://chat.example.com'));

        await userEvent.click(screen.getByTestId('ServerQRModal__copyLink'));
        await waitFor(() => {
            expect(screen.getByTestId('ServerQRModal__copyLink')).toHaveTextContent('Copied');
        });

        await userEvent.click(screen.getByLabelText(/Direct app link/));
        expect(screen.getByTestId('ServerQRModal__copyLink')).toHaveTextContent('Copy link');

        await userEvent.click(screen.getByTestId('ServerQRModal__copyLink'));
        expect(screen.getByTestId('ServerQRModal__copyLink')).toHaveTextContent('Copy link');

        resolveSecondWrite();
        await waitFor(() => {
            expect(screen.getByTestId('ServerQRModal__copyLink')).toHaveTextContent('Copied');
        });
    });

    test('surfaces clipboard errors and keeps selectable HTML embed snippet visible until resolved or value changes', async () => {
        jest.useFakeTimers();
        const user = userEvent.setup({advanceTimers: jest.advanceTimersByTime});
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
        writeText.
            mockRejectedValueOnce(new Error('Clipboard blocked')).
            mockRejectedValueOnce(new Error('Clipboard blocked again')).
            mockResolvedValueOnce(undefined);

        try {
            renderWithContext(<ServerQRModal/>, makeState('https://chat.example.com', 'Acme Chat'));

            await user.click(screen.getByTestId('ServerQRModal__copyEmbed'));

            await waitFor(() => {
                expect(screen.getByTestId('ServerQRModal__copyError')).toHaveTextContent(/copy it manually/i);
            });
            expect(screen.getByTestId('ServerQRModal__embedPreview')).toHaveTextContent(
                '<a href="https://chat.example.com/landing"><img src="https://chat.example.com/api/v4/server_qr" alt="Join Acme Chat" width="200" height="200" /></a>',
            );

            // Must stay visible past the 4s copy-confirmation window so the user can select and copy manually.
            await act(async () => {
                jest.advanceTimersByTime(6000);
            });
            expect(screen.getByTestId('ServerQRModal__embedPreview')).toBeInTheDocument();
            expect(screen.getByTestId('ServerQRModal__copyError')).toBeInTheDocument();

            // Switching modes and switching back clears the previous failure instead of resurrecting it.
            await user.click(screen.getByLabelText(/Direct app link/));
            expect(screen.queryByTestId('ServerQRModal__embedPreview')).not.toBeInTheDocument();
            expect(screen.queryByTestId('ServerQRModal__copyError')).not.toBeInTheDocument();

            await user.click(screen.getByLabelText(/Universal link/));
            expect(screen.queryByTestId('ServerQRModal__embedPreview')).not.toBeInTheDocument();
            expect(screen.queryByTestId('ServerQRModal__copyError')).not.toBeInTheDocument();

            // A subsequent failure and successful retry clear the error and manual snippet cleanly.
            await user.click(screen.getByTestId('ServerQRModal__copyEmbed'));
            await waitFor(() => {
                expect(screen.getByTestId('ServerQRModal__copyError')).toBeInTheDocument();
                expect(screen.getByTestId('ServerQRModal__embedPreview')).toBeInTheDocument();
            });

            await user.click(screen.getByTestId('ServerQRModal__copyEmbed'));
            await waitFor(() => {
                expect(screen.getByTestId('ServerQRModal__copyEmbed')).toHaveTextContent('Copied HTML');
            });
            expect(screen.queryByTestId('ServerQRModal__embedPreview')).not.toBeInTheDocument();
            expect(screen.queryByTestId('ServerQRModal__copyError')).not.toBeInTheDocument();
        } finally {
            jest.useRealTimers();
        }
    });

    test('supports Team Invite QR scope, keyboard tab navigation, and ARIA tabpanel semantics', async () => {
        renderWithContext(
            <ServerQRModal
                teamId='team123'
                teamDisplayName='Engineering'
                inviteUrl='https://chat.example.com/signup_user_complete/?id=inv1'
            />,
            makeState(),
        );

        const teamTab = screen.getByRole('tab', {name: 'Team invite QR'});
        const serverTab = screen.getByRole('tab', {name: 'Server QR'});
        const panel = screen.getByRole('tabpanel');

        expect(teamTab).toHaveAttribute('aria-selected', 'true');
        expect(teamTab).toHaveAttribute('tabindex', '0');
        expect(serverTab).toHaveAttribute('aria-selected', 'false');
        expect(serverTab).toHaveAttribute('tabindex', '-1');
        expect(panel).toHaveAttribute('aria-labelledby', teamTab.id);

        expect(screen.getByText('Invite QR code for Engineering')).toBeInTheDocument();
        expect(screen.getByTestId('ServerQRModal__urlPreview')).toHaveTextContent('https://chat.example.com/signup_user_complete/?id=inv1');
        expect(screen.getByRole('img', {name: 'QR code to join this team'}).getAttribute('src')).toContain('/api/v4/teams/team123/invite_qr?format=png');
        expect(screen.getByTestId('ServerQRModal__downloadPng')).toHaveAttribute('download', 'team-invite-qr.png');
        expect(screen.queryByTestId('ServerQRModal__copyEmbed')).not.toBeInTheDocument();

        teamTab.focus();
        await userEvent.keyboard('{ArrowRight}');

        expect(serverTab).toHaveFocus();
        expect(serverTab).toHaveAttribute('aria-selected', 'true');
        expect(serverTab).toHaveAttribute('tabindex', '0');
        expect(teamTab).toHaveAttribute('tabindex', '-1');
        expect(panel).toHaveAttribute('aria-labelledby', serverTab.id);
        expect(screen.getByText('Share server QR code')).toBeInTheDocument();
        expect(screen.getByTestId('ServerQRModal__copyEmbed')).toBeInTheDocument();
        expect(screen.getByRole('img', {name: 'QR code to add this Bettermost server'}).getAttribute('src')).toContain('/api/v4/server_qr?mode=landing&format=png');

        await userEvent.keyboard('{ArrowLeft}');
        expect(teamTab).toHaveFocus();
        expect(teamTab).toHaveAttribute('aria-selected', 'true');
        expect(panel).toHaveAttribute('aria-labelledby', teamTab.id);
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
