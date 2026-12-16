// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {StatusOK} from '@mattermost/types/client4';
import type {MobileQRLoginToken} from '@mattermost/types/users';

import {Client4} from 'mattermost-redux/client';

import {mobileQRLoginRedeemed} from 'actions/views/mobile_qr_login';

import {act, fireEvent, renderWithContext, screen, within} from 'tests/react_testing_utils';
import {ModalIdentifiers} from 'utils/constants';

import MobileQRLoginModal from './mobile_qr_login_modal';

describe('MobileQRLoginModal', () => {
    const NOW = 1_700_000_000_000;
    const SOURCE_SESSION_ID = 'source_session';

    const makeToken = (qrCode: string, ttlSeconds: number): MobileQRLoginToken => ({
        link: `bettermost://example.com/login/mobile_qr?t=${qrCode}`,
        qr_code: qrCode,
        expires_at: Date.now() + (ttlSeconds * 1000),
        session_id: SOURCE_SESSION_ID,
    });

    beforeEach(() => {
        // This suite advances the monotonic clock independently of wall-clock changes.
        jest.useFakeTimers({doNotFake: []});
        jest.setSystemTime(NOW);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    const flush = () => act(async () => {
        await jest.advanceTimersByTimeAsync(0);
    });

    test('cancels a displayed code on the server and immediately takes it off screen', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('ONE_USE', 60), can_revoke: true});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        const view = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        await flush();
        expect(revoke).toHaveBeenCalledWith('ONE_USE');
        expect(screen.getByText('This code has been cancelled.')).toBeVisible();
        view.unmount();
        expect(revoke).toHaveBeenCalledTimes(1);
    });

    test.each([new Error('offline'), {status_code: 409, server_error_id: 'other'}])('does not claim cancellation after an unrelated error %p', async (error) => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('ONE_USE', 60), can_revoke: true});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValueOnce(error).mockResolvedValue({status: 'OK'});
        const view = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        await flush();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('may still work');
        view.unmount();
        expect(revoke).toHaveBeenCalledTimes(2);
    });

    test.each(['pending', 'failed'])('offers a retry after navigating away during a %s cancellation', async (stage) => {
        let reject: (reason: Error) => void = () => {};
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('CANCEL_ME', 60), can_revoke: true});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').
            mockReturnValueOnce(new Promise((_, rejectRequest) => {
                reject = rejectRequest;
            })).
            mockResolvedValueOnce({status: 'OK'});
        const view = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        if (stage === 'failed') {
            reject(new Error('offline'));
            await flush();
        }

        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Show my sign-in code'})).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('may still work');
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        await flush();
        if (stage === 'pending') {
            reject(new Error('offline'));
            await flush();
        }
        expect(screen.getByText('This code has been cancelled.')).toBeVisible();
        view.unmount();
        expect(revoke.mock.calls).toEqual([['CANCEL_ME'], ['CANCEL_ME']]);
    });

    test('a confirmed inactive code stops retry without claiming cancellation or hiding a sign-in', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('USED', 60), can_revoke: true, expires_in: 60, code_id: 'here'});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue({
            status_code: 409,
            server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error',
        });
        const view = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        await flush();
        expect(screen.getByText(/This code no longer works/)).toBeVisible();
        expect(screen.queryByText('This code has been cancelled.')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
        act(() => {
            view.store.dispatch(mobileQRLoginRedeemed({
                sourceSessionId: SOURCE_SESSION_ID,
                codeId: 'here',
                sessionId: 'phone',
                platform: 'Android',
                os: '',
            }));
        });
        expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeEnabled();
        view.unmount();
        expect(revoke).toHaveBeenCalledTimes(1);
    });

    test.each(['visible', 'failed'])('keeps cancellation available for a delayed code after the scan countdown ends (%s)', async (stage) => {
        let issue: (token: MobileQRLoginToken) => void = () => {};
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValueOnce(new Promise((resolve) => {
            issue = resolve;
        }));
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        jest.advanceTimersByTime(5_000);
        issue({...makeToken('ISSUED_LATE', 60), can_revoke: true, expires_in: 60});
        await flush();
        expect(screen.getByRole('img')).toBeVisible();

        expect(screen.getByText('Scan within 0:55')).toBeVisible();
        if (stage === 'failed') {
            revoke.mockRejectedValueOnce(new Error('offline'));
            fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
            await flush();
        }
        act(() => {
            jest.advanceTimersByTime(55_000);
        });
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.queryByText('This code has expired.')).not.toBeInTheDocument();
        expect(screen.getByText(/may still work/)).toBeVisible();
        expect(screen.queryByText(/Scan within/)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Show my sign-in code'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        await flush();
        expect(revoke).toHaveBeenLastCalledWith('ISSUED_LATE');
        expect(screen.getByText('This code has been cancelled.')).toBeVisible();
        expect(screen.getByRole('button', {name: 'Generate new code'})).toBeEnabled();
    });

    test('only offers a replacement after the latest expiry if a hidden code was never cancelled', async () => {
        let issue: (token: MobileQRLoginToken) => void = () => {};
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockReturnValueOnce(new Promise((resolve) => {
                issue = resolve;
            })).
            mockImplementationOnce(async () => ({...makeToken('SECOND', 60), expires_in: 60}));
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        jest.advanceTimersByTime(5_000);
        issue({...makeToken('FIRST', 60), can_revoke: true, expires_in: 60});
        await flush();

        act(() => {
            jest.advanceTimersByTime(60_000);
        });
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Cancel code'})).toBeEnabled();
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        expect(create).toHaveBeenCalledTimes(1);
        expect(revoke).not.toHaveBeenCalled();

        act(() => {
            jest.advanceTimersByTime(1000);
        });
        expect(screen.getByText('This code has expired.')).toBeVisible();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Generate new code'}));
        await flush();
        expect(create).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,SECOND');
    });

    test('an unconfirmed cancellation survives a clock adjustment and ends after the full lifetime from receipt', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('RETRY', 60), can_revoke: true, expires_in: 60});
        jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue(new Error('offline'));
        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        await flush();
        jest.setSystemTime(NOW + 3_600_000);
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.getByRole('button', {name: 'Cancel code'})).toBeEnabled();
        expect(screen.getByRole('alert')).toHaveTextContent('may still work');
        act(() => {
            jest.advanceTimersByTime(61_000);
        });
        expect(screen.getByText('This code has expired.')).toBeVisible();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
    });

    test('does not offer a cancellation retry if the code expired while the page was cached', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('SHORT', 60), can_revoke: true});
        jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue(new Error('offline'));
        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        await flush();
        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        jest.setSystemTime(NOW + 61_000);
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.getByText('This code has expired.')).toBeVisible();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });

    test('accepts confirmation of the original cancellation after a cached page is restored', async () => {
        let resolve: (result: StatusOK) => void = () => {};
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('CANCEL_ME', 60), can_revoke: true});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockReturnValue(new Promise((r) => {
            resolve = r;
        }));
        const view = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        resolve({status: 'OK'});
        await flush();
        expect(screen.getByText('This code has been cancelled.')).toBeVisible();
        view.unmount();
        expect(revoke).toHaveBeenCalledTimes(1);
    });

    test.each([true, false])('revokes unused codes on close, including a late response (already loaded: %s)', async (loaded) => {
        let resolve: (token: MobileQRLoginToken) => void = () => {};
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValue(new Promise((r) => {
            resolve = r;
        }));
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        const view = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        const token = {...makeToken('UNUSED', 60), can_revoke: true};
        if (loaded) {
            resolve(token);
            await flush();
        }
        view.unmount();
        if (!loaded) {
            resolve(token);
            await flush();
        }
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(revoke).toHaveBeenCalledWith('UNUSED');
    });

    test.each([true, false])('requires a fresh code after returning from the back/forward cache (already loaded: %s)', async (loaded) => {
        let resolve: (token: MobileQRLoginToken) => void = () => {};
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockReturnValueOnce(new Promise((r) => {
                resolve = r;
            })).
            mockResolvedValueOnce(makeToken('FRESH', 60));
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        const token = {...makeToken('DISCARDED', 60), can_revoke: true};
        if (loaded) {
            resolve(token);
            await flush();
        }

        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(create).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();
        if (!loaded) {
            resolve(token);
            await flush();
        }
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,FRESH');
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(revoke).toHaveBeenCalledWith('DISCARDED');
    });

    test('opens with a warning and no token, then conceals the code when leaving the tab', async () => {
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue(makeToken('HIDDEN', 60));
        renderWithContext(<MobileQRLoginModal/>);

        expect(screen.getByText('Never share this code or a screenshot')).toBeVisible();
        expect(screen.getByText(/sign in as you/)).toBeVisible();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(create).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        expect(screen.getByRole('img')).toHaveAttribute('draggable', 'false');
        expect(screen.getByText('Never share this code or a screenshot')).toBeVisible();
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
        const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        fireEvent(document, new Event('visibilitychange'));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        hidden.mockReturnValue(false);
        fireEvent(document, new Event('visibilitychange'));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        expect(screen.getByRole('img')).toBeVisible();
        expect(create).toHaveBeenCalledTimes(1);
    });

    test('shows a loading state, then the QR code, instructions and countdown', async () => {
        let resolve: (token: MobileQRLoginToken) => void = () => {};
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValue(new Promise((r) => {
            resolve = r;
        }));

        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));

        expect(screen.getByText('Generating code…')).toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();

        await act(async () => {
            resolve(makeToken('QRDATA', 90));
        });

        const image = screen.getByRole('img', {name: 'QR code to sign in to the Bettermost mobile app'});
        expect(image).toHaveAttribute('src', 'data:image/png;base64,QRDATA');
        expect(screen.getByText(/Scan with your own phone\. This code works once and is valid for up to 90 seconds/)).toBeInTheDocument();
        expect(screen.getByText('Scan within 1:30')).toBeInTheDocument();
        expect(Client4.createMobileQRLoginToken).toHaveBeenCalledTimes(1);
    });

    test('counts down each second without using a live region', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue(makeToken('QRDATA', 90));

        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        const countdown = screen.getByText('Scan within 1:30');
        expect(countdown.closest('[aria-live]')).toBeNull();
        expect(countdown.closest('[role="status"]')).toBeNull();

        await act(async () => {
            jest.advanceTimersByTime(5000);
        });

        expect(screen.getByText('Scan within 1:25')).toBeInTheDocument();
    });

    test('uses expires_in to avoid clock-skew premature expiry when expires_at is in the past', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({
            link: 'bettermost://example.com/login/mobile_qr?t=SKEWED',
            qr_code: 'SKEWED',
            expires_at: NOW - 120_000,
            expires_in: 90,
            session_id: SOURCE_SESSION_ID,
        });

        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        expect(screen.getByRole('img', {name: 'QR code to sign in to the Bettermost mobile app'})).toBeInTheDocument();
        expect(screen.queryByText('This code has expired.')).not.toBeInTheDocument();
        expect(screen.getByText(/is valid for up to 90 seconds/)).toBeInTheDocument();
        expect(screen.getByText('Scan within 1:30')).toBeInTheDocument();

        await act(async () => {
            jest.advanceTimersByTime(5000);
        });

        expect(screen.getByText('Scan within 1:25')).toBeInTheDocument();
    });

    test('hides the QR code when expired and generates a new one on request', async () => {
        const createToken = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockImplementationOnce(async () => makeToken('FIRST', 60)).
            mockImplementationOnce(async () => makeToken('SECOND', 60));

        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,FIRST');
        expect(screen.getByText(/is valid for up to 60 seconds/)).toBeInTheDocument();

        await act(async () => {
            jest.advanceTimersByTime(60_000);
        });

        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('This code has expired.');
        expect(screen.queryByText(/Scan within/)).not.toBeInTheDocument();
        expect(screen.getByText('Never share this code or a screenshot')).toBeInTheDocument();
        expect(screen.queryByText(/is valid for up to 60 seconds/)).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'Generate new code'}));
        await flush();

        expect(createToken).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,SECOND');
        expect(screen.queryByText('This code has expired.')).not.toBeInTheDocument();
        expect(screen.getByText(/is valid for up to 60 seconds/)).toBeInTheDocument();
    });

    test('shows a session error without a retry button on 403', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockRejectedValue({
            status_code: 403,
            server_error_id: 'api.user.mobile_qr_login.session_not_allowed.app_error',
            message: 'forbidden',
        });

        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        expect(screen.getByRole('alert')).toHaveTextContent("You can't create a sign-in code from this session.");
        expect(screen.queryByRole('button', {name: 'Try again'})).not.toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });

    test('shows a generic error with a retry button for other failures', async () => {
        const createToken = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockRejectedValueOnce({status_code: 500, message: 'boom'}).
            mockResolvedValueOnce(makeToken('RETRY', 90));

        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        expect(screen.getByRole('alert')).toHaveTextContent("We couldn't generate a sign-in code. Try again.");

        fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
        await flush();

        expect(createToken).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,RETRY');
    });

    test('clears its timer on unmount', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue(makeToken('QRDATA', 90));

        const setIntervalSpy = jest.spyOn(global, 'setInterval');
        const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

        const {unmount} = renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        await flush();

        expect(setIntervalSpy).toHaveBeenCalled();
        const intervalId = setIntervalSpy.mock.results[setIntervalSpy.mock.results.length - 1].value;
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(intervalId);

        unmount();

        expect(clearIntervalSpy).toHaveBeenCalledWith(intervalId);
    });

    describe('after the code is redeemed', () => {
        const redeemed = {sourceSessionId: SOURCE_SESSION_ID, sessionId: 'new_session', platform: 'iPhone', os: 'iOS 18'};

        const renderRedeemed = async (event: Partial<typeof redeemed> = {}) => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue(makeToken('QRDATA', 90));

            const result = renderWithContext(<MobileQRLoginModal/>, {
                entities: {users: {currentUserId: 'user1'}},
                views: {modals: {modalState: {[ModalIdentifiers.MOBILE_QR_LOGIN]: {open: true}}}},
            });
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();

            await act(async () => {
                result.store.dispatch(mobileQRLoginRedeemed({...redeemed, ...event}));
            });
            return result;
        };

        test.each([
            {stage: 'private', codeId: 'here', previousId: 'other_tab'},
            {stage: 'loading', codeId: 'here', previousId: 'other_tab'},
        ])('ignores an earlier sign-in at $stage when issuing code $codeId', async ({stage, codeId, previousId}) => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('NEW', 60), code_id: codeId, can_revoke: Boolean(codeId)});
            const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>);
            if (stage === 'loading') {
                fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            }
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: previousId}));
            });
            if (stage === 'private') {
                fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            }
            await flush();
            expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,NEW');
            expect(revoke).not.toHaveBeenCalled();

            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId, sessionId: 'second_session'}));
            });
            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone');
            view.unmount();
            expect(revoke).not.toHaveBeenCalled();
        });

        test.each(['here', undefined])('shows buffered phone notices once the source session for code %s is known', async (codeId) => {
            let issue: (token: MobileQRLoginToken) => void = () => {};
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValueOnce(new Promise((resolve) => {
                issue = resolve;
            }));
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const signOut = jest.spyOn(Client4, 'revokeSession').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>, {entities: {users: {currentUserId: 'user1'}}});
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed(redeemed));
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, sessionId: 'android', platform: 'Android', os: ''}));
            });
            expect(screen.getByText('Generating code…')).toBeVisible();
            issue({...makeToken('FRESH', 60), code_id: codeId, can_revoke: Boolean(codeId)});
            await flush();

            expect(screen.getByText(/Signed in on iPhone/)).toBeVisible();
            const android = screen.getByRole('group', {name: /Signed in on Android/});
            fireEvent.click(within(android).getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();
            expect(signOut.mock.calls).toEqual([['user1', 'android']]);
            expect(within(android).getByText('Device signed out.')).toBeVisible();
            expect(within(screen.getByRole('group', {name: /Signed in on iPhone/})).getByRole('button')).toBeEnabled();
            expect(cancel).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole('button', {name: 'Back to my code'}));
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed(redeemed));
            });
            expect(screen.queryByText(/Signed in on/)).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,FRESH');
            expect(cancel).not.toHaveBeenCalled();
        });

        test.each(['during', 'after'])('retains an earlier code’s phone sign-out notice delivered %s replacement', async (delivery) => {
            let replace: (token: MobileQRLoginToken) => void = () => {};
            const create = jest.spyOn(Client4, 'createMobileQRLoginToken').
                mockResolvedValueOnce({...makeToken('FIRST', 60), code_id: 'first', can_revoke: true}).
                mockReturnValueOnce(new Promise((resolve) => {
                    replace = resolve;
                }));
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue({status_code: 409, server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error'});
            const signOut = jest.spyOn(Client4, 'revokeSession').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>, {entities: {users: {currentUserId: 'user1'}}});
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
            await flush();
            fireEvent.click(screen.getByRole('button', {name: 'Generate new code'}));
            const deliver = () => act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: 'first'}));
            });
            if (delivery === 'during') {
                deliver();
            }
            replace({...makeToken('SECOND', 60), code_id: 'second', can_revoke: true});
            await flush();
            if (delivery === 'after') {
                deliver();
            }
            expect(screen.getByText(/Signed in on iPhone/)).toBeVisible();
            expect(screen.getByText(/earlier code/)).toBeVisible();
            fireEvent.click(screen.getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();
            expect(signOut.mock.calls).toEqual([['user1', redeemed.sessionId]]);
            fireEvent.click(screen.getByRole('button', {name: 'Back to my code'}));
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,SECOND');
            expect(create).toHaveBeenCalledTimes(2);
            expect(cancel.mock.calls).toEqual([['FIRST']]);
            view.unmount();
            expect(cancel.mock.calls).toEqual([['FIRST'], ['SECOND']]);
        });

        test('honors a matching code even if its device event arrives before the create request resolves', async () => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('USED', 60), code_id: 'here', can_revoke: true});
            const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>);
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: 'here'}));
            });
            await flush();
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone');
            view.unmount();
            expect(revoke).not.toHaveBeenCalled();
        });

        test('keeps the device sign-out option after returning from the back/forward cache', async () => {
            await renderRedeemed();
            fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
            fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeVisible();
        });

        test('a session-only notice from an older node confirms the phone without consuming or matching this tab’s code', async () => {
            const create = jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('LOCAL', 60), code_id: 'here', can_revoke: true});
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const revoke = jest.spyOn(Client4, 'revokeSession').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>, {entities: {users: {currentUserId: 'user1'}}});
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed(redeemed));
            });

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone');
            expect(screen.getByText(/code from another tab/)).toBeVisible();
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            expect(cancel).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();
            expect(revoke).toHaveBeenCalledWith('user1', redeemed.sessionId);
            expect(screen.getByText('Device signed out.')).toBeVisible();

            fireEvent.click(screen.getByRole('button', {name: 'Back to my code'}));
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,LOCAL');
            expect(create).toHaveBeenCalledTimes(1);
            expect(cancel).not.toHaveBeenCalled();
            view.unmount();
            expect(cancel.mock.calls).toEqual([['LOCAL']]);
        });

        test.each(['legacy', 'earlier'])('lets the user cancel the hidden code and retry during a slow %s device sign-out', async (kind) => {
            let finishSignOut: (value: StatusOK) => void = () => {};
            const revoke = jest.spyOn(Client4, 'revokeSession').mockReturnValue(new Promise((resolve) => {
                finishSignOut = resolve;
            }));
            const create = jest.spyOn(Client4, 'createMobileQRLoginToken');
            if (kind === 'earlier') {
                create.mockResolvedValueOnce({...makeToken('FIRST', 60), code_id: 'first', can_revoke: true});
            }
            create.mockImplementationOnce(async () => ({...makeToken('CURRENT', 60), code_id: 'here', can_revoke: true}));
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>, {entities: {users: {currentUserId: 'user1'}}});
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            if (kind === 'earlier') {
                await act(async () => {
                    jest.advanceTimersByTime(60_000);
                });
                fireEvent.click(screen.getByRole('button', {name: 'Generate new code'}));
                await flush();
                cancel.mockClear();
            }
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: kind === 'earlier' ? 'first' : undefined}));
            });
            fireEvent.click(screen.getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();
            expect(revoke).toHaveBeenCalledWith('user1', redeemed.sessionId);
            expect(screen.queryByRole('img')).not.toBeInTheDocument();

            cancel.mockRejectedValueOnce(new Error('offline'));
            fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
            expect(screen.getByText('Cancelling code…')).toBeVisible();
            await flush();
            expect(screen.getByRole('alert')).toHaveTextContent('may still work');
            fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
            await flush();
            expect(cancel.mock.calls).toEqual([['CURRENT'], ['CURRENT']]);
            expect(screen.getByText('This code has been cancelled.')).toBeVisible();
            expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: /Sign out that device/})).toBeDisabled();

            finishSignOut({status: 'OK'});
            await flush();
            expect(screen.getByText('Device signed out.')).toBeVisible();
            expect(screen.getByText('This code has been cancelled.')).toBeVisible();
            expect(screen.queryByRole('button', {name: 'Back to my code'})).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', {name: 'Back to sign-in'}));
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Generate new code'})).toBeEnabled();
            view.unmount();
            expect(cancel).toHaveBeenCalledTimes(2);
        });

        test('keeps the exact match confirmed alongside a later session-only notice', async () => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('LOCAL', 60), code_id: 'here', can_revoke: true});
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>);
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            expect(screen.getByRole('img')).toBeVisible();
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, sessionId: 'matched', codeId: 'here'}));
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, sessionId: 'other', platform: 'Android'}));
            });
            expect(screen.getByText(/Signed in on iPhone/)).toBeVisible();
            expect(screen.getByText(/Signed in on Android/)).toBeVisible();
            expect(screen.getAllByText(/code from another tab/)).toHaveLength(1);
            expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
            expect(screen.queryByRole('button', {name: 'Back to my code'})).not.toBeInTheDocument();
            view.unmount();
            expect(cancel).not.toHaveBeenCalled();
        });

        test('a delayed sign-in for a different code cannot retire the code displayed in this tab', async () => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('LOCAL_CODE', 60), code_id: 'here', can_revoke: true});
            const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>);
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: 'other_tab'}));
            });
            expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,LOCAL_CODE');
            expect(screen.queryByText(/Signed in on/)).not.toBeInTheDocument();
            expect(revoke).not.toHaveBeenCalled();
            view.unmount();
            expect(revoke.mock.calls).toEqual([['LOCAL_CODE']]);
        });

        test('keeps the correct device confirmation when a second code on the same workstation is redeemed', async () => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('LOCAL_CODE', 60), code_id: 'here', can_revoke: true});
            const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = renderWithContext(<MobileQRLoginModal/>);
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: 'here'}));
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, sessionId: 'other_session', platform: 'Android', codeId: 'other_tab'}));
            });
            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone');
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            view.unmount();
            expect(revoke).not.toHaveBeenCalled();
        });

        test('replaces the QR code with a success message instead of closing', async () => {
            await renderRedeemed();

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone (iOS 18) just now.');
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            expect(screen.queryByText(/Scan within/)).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeEnabled();
            expect(screen.getByRole('button', {name: 'Done'})).toBeInTheDocument();
        });

        test('ignores an event for a different source session', async () => {
            const {store} = await renderRedeemed({sourceSessionId: 'another_session'});

            expect(store.getState().views.mobileQRLogin.redemptions.new_session?.sourceSessionId).toBe('another_session');
            expect(screen.getByRole('img')).toBeInTheDocument();
            expect(screen.queryByText(/Signed in on/)).not.toBeInTheDocument();
            expect(screen.queryByRole('button', {name: 'Not you? Sign out that device'})).not.toBeInTheDocument();
            expect(screen.queryByRole('button', {name: 'Done'})).not.toBeInTheDocument();
        });

        test('does not erase confirmation UI when another workstation session redeems later', async () => {
            const {store} = await renderRedeemed();

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone (iOS 18) just now.');
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeEnabled();

            await act(async () => {
                store.dispatch(mobileQRLoginRedeemed({
                    sourceSessionId: 'workstation_b',
                    sessionId: 'mobile_session_b',
                    platform: 'Android',
                    os: 'Android 15',
                }));
            });

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone (iOS 18) just now.');
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeEnabled();
            expect(store.getState().views.mobileQRLogin.redemptions.new_session?.sessionId).toBe('new_session');
            expect(store.getState().views.mobileQRLogin.redemptions.mobile_session_b?.sessionId).toBe('mobile_session_b');
        });

        test('keeps the source session after generating a new code', async () => {
            const createToken = jest.spyOn(Client4, 'createMobileQRLoginToken').
                mockResolvedValueOnce(makeToken('FIRST', 60)).
                mockResolvedValueOnce(makeToken('SECOND', 60));
            const result = renderWithContext(<MobileQRLoginModal/>, {entities: {users: {currentUserId: 'user1'}}});
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();
            await act(async () => {
                jest.advanceTimersByTime(60_000);
            });
            fireEvent.click(screen.getByRole('button', {name: 'Generate new code'}));
            await flush();
            expect(createToken).toHaveBeenCalledTimes(2);

            await act(async () => {
                result.store.dispatch(mobileQRLoginRedeemed({...redeemed, sessionId: 'new_session'}));
            });

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone (iOS 18) just now.');
        });

        test.each([
            ['only the platform', {platform: 'iPhone', os: ''}, 'Signed in on iPhone just now.'],
            ['only the OS', {platform: '', os: 'iOS 18'}, 'Signed in on iOS 18 just now.'],
            ['the same platform and OS', {platform: 'Android', os: 'Android'}, 'Signed in on Android just now.'],
            ['neither', {platform: '', os: ''}, 'Signed in on a mobile device just now.'],
        ])('handles an event with %s', async (_name, event, message) => {
            await renderRedeemed(event);

            expect(screen.getByRole('status')).toHaveTextContent(message);
        });

        test('preserves redemption confirmation if regeneration fails while previous code redeems', async () => {
            const createToken = jest.spyOn(Client4, 'createMobileQRLoginToken').
                mockResolvedValueOnce(makeToken('FIRST', 60)).
                mockRejectedValueOnce({status_code: 500, message: 'boom'});

            const result = renderWithContext(<MobileQRLoginModal/>);
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
            await flush();

            await act(async () => {
                jest.advanceTimersByTime(60_000);
            });
            fireEvent.click(screen.getByRole('button', {name: 'Generate new code'}));
            await flush();
            expect(createToken).toHaveBeenCalledTimes(2);
            expect(screen.getByRole('alert')).toHaveTextContent("We couldn't generate a sign-in code. Try again.");

            await act(async () => {
                result.store.dispatch(mobileQRLoginRedeemed(redeemed));
            });

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone (iOS 18) just now.');
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeInTheDocument();
        });

        test('subtracts request latency from local countdown derived from expires_in', async () => {
            let resolveToken: (value: MobileQRLoginToken) => void = () => {};
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValueOnce(new Promise<MobileQRLoginToken>((resolve) => {
                resolveToken = resolve;
            }));

            renderWithContext(<MobileQRLoginModal/>);
            fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));

            await act(async () => {
                jest.advanceTimersByTime(5_000);
                resolveToken({...makeToken('DELAYED', 90), expires_in: 90});
            });
            await flush();

            expect(screen.getByText('Scan within 1:25')).toBeInTheDocument();

            await act(async () => {
                jest.advanceTimersByTime(85_000);
            });

            expect(screen.getByText('This code has expired.')).toBeInTheDocument();
        });

        test('Done closes the modal', async () => {
            const {store} = await renderRedeemed();

            fireEvent.click(screen.getByRole('button', {name: 'Done'}));

            expect(store.getState().views.modals.modalState[ModalIdentifiers.MOBILE_QR_LOGIN]).toBeUndefined();
            expect(store.getState().views.mobileQRLogin.redemptions).toEqual({});
        });

        test('signs out the new device and confirms it', async () => {
            let resolve: (value: StatusOK) => void = () => {};
            const revoke = jest.spyOn(Client4, 'revokeSession').mockReturnValue(new Promise<StatusOK>((r) => {
                resolve = r;
            }));
            await renderRedeemed();

            fireEvent.click(screen.getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();

            expect(revoke).toHaveBeenCalledTimes(1);
            expect(revoke).toHaveBeenCalledWith('user1', 'new_session');
            expect(screen.getByRole('button', {name: /Not you\? Sign out that device/})).toBeDisabled();

            await act(async () => {
                resolve({status: 'OK'});
            });

            expect(screen.getByText('Device signed out.')).toBeInTheDocument();
            expect(screen.queryByRole('button', {name: /Sign out that device/})).not.toBeInTheDocument();
        });

        test('shows an error and allows retrying when signing out fails', async () => {
            const revoke = jest.spyOn(Client4, 'revokeSession').
                mockRejectedValueOnce({status_code: 500, message: 'boom'}).
                mockResolvedValueOnce({status: 'OK'});
            await renderRedeemed();

            fireEvent.click(screen.getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();

            expect(screen.getByRole('alert')).toHaveTextContent("Couldn't sign out that device. Try again from Profile > Security > View and Log Out of Active Sessions.");
            expect(screen.queryByText('Device signed out.')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeEnabled();

            fireEvent.click(screen.getByRole('button', {name: 'Not you? Sign out that device'}));
            await flush();

            expect(revoke).toHaveBeenCalledTimes(2);
            expect(screen.getByText('Device signed out.')).toBeInTheDocument();
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });
    });
});
