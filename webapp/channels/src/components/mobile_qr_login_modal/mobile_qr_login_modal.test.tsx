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

    const advance = (ms: number) => act(() => {
        jest.advanceTimersByTime(ms);
    });

    const clickButton = async (name: string) => {
        fireEvent.click(screen.getByRole('button', {name}));
        await flush();
    };

    const openCode = async () => {
        const view = renderWithContext(<MobileQRLoginModal/>, {entities: {users: {currentUserId: 'user1'}}});
        await clickButton('Show my sign-in code');
        return view;
    };

    test('cancels a displayed code on the server and immediately takes it off screen', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('ONE_USE', 60), can_revoke: true});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        const view = await openCode();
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
        const view = await openCode();
        await clickButton('Cancel code');
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('may still work');
        view.unmount();
        expect(revoke).toHaveBeenCalledTimes(2);
    });

    test.each([
        {start: 'click', outcome: 'pending'},
        {start: 'click', outcome: 'failed'},
        {start: 'pagehide', outcome: 'pending'},
        {start: 'pagehide', outcome: 'failed'},
    ])('keeps a $outcome cancellation started by $start retryable on history restore', async ({start, outcome}) => {
        const {promise, reject} = Promise.withResolvers<StatusOK>();
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('SHOWN', 60), can_revoke: true, expires_in: 60});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').
            mockReturnValueOnce(promise).
            mockResolvedValueOnce({status: 'OK'});
        const view = await openCode();
        expect(screen.getByRole('img')).toBeVisible();
        if (start === 'click') {
            fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
        }
        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        expect(revoke.mock.calls).toEqual([['SHOWN']]);
        if (outcome === 'failed') {
            reject(new Error('offline'));
            await flush();
        }
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Show my sign-in code'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('may still work');
        await clickButton('Cancel code');
        if (outcome === 'pending') {
            reject(new Error('late failure'));
            await flush();
        }
        expect(create).toHaveBeenCalledTimes(1);
        expect(screen.getByText('This code has been cancelled.')).toBeVisible();
        expect(screen.getByRole('button', {name: 'Generate new code'})).toBeEnabled();
        view.unmount();
        expect(revoke.mock.calls).toEqual([['SHOWN'], ['SHOWN']]);
    });

    test('a confirmed inactive code stops retry without claiming cancellation or hiding a sign-in', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('USED', 60), can_revoke: true, expires_in: 60, code_id: 'here'});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue({
            status_code: 409,
            server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error',
        });
        const view = await openCode();
        await clickButton('Cancel code');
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
        const {promise, resolve: issue} = Promise.withResolvers<MobileQRLoginToken>();
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValueOnce(promise);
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
            await clickButton('Cancel code');
        }
        advance(55_000);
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

    test.each([true, undefined])('subtracts request latency and waits for expiry before replacement (can_revoke: %s)', async (canRevoke) => {
        const {promise, resolve: issue} = Promise.withResolvers<MobileQRLoginToken>();
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockReturnValueOnce(promise).
            mockImplementationOnce(async () => ({...makeToken('SECOND', 60), expires_in: 60}));
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        renderWithContext(<MobileQRLoginModal/>);
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        jest.advanceTimersByTime(5_000);
        issue({...makeToken('FIRST', 60), can_revoke: canRevoke, expires_in: 60});
        await flush();

        expect(screen.getByText('Scan within 0:55')).toBeVisible();
        advance(55_000);
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        if (canRevoke) {
            expect(screen.getByRole('button', {name: 'Cancel code'})).toBeEnabled();
        } else {
            expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
            expect(screen.getByRole('status')).toHaveTextContent('Wait for it to expire');
            expect(screen.getByRole('status')).not.toHaveTextContent(/cancel/i);
        }
        advance(5_000);
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        expect(create).toHaveBeenCalledTimes(1);
        expect(revoke).not.toHaveBeenCalled();

        advance(1000);
        expect(screen.getByText('This code has expired.')).toBeVisible();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
        await clickButton('Generate new code');
        expect(create).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,SECOND');
    });

    test('an unconfirmed cancellation survives a clock adjustment and ends after the full lifetime from receipt', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('RETRY', 60), can_revoke: true, expires_in: 60});
        jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue(new Error('offline'));
        await openCode();
        await clickButton('Cancel code');
        jest.setSystemTime(NOW + 3_600_000);
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.getByRole('button', {name: 'Cancel code'})).toBeEnabled();
        expect(screen.getByRole('alert')).toHaveTextContent('may still work');
        advance(61_000);
        expect(screen.getByText('This code has expired.')).toBeVisible();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
    });

    test('does not offer a cancellation retry if the code expired while the page was cached', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('SHORT', 60), can_revoke: true});
        jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue(new Error('offline'));
        await openCode();
        await clickButton('Cancel code');
        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        advance(61_000);
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.getByText('This code has expired.')).toBeVisible();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });

    test('accepts confirmation of the original cancellation after a cached page is restored', async () => {
        const {promise, resolve} = Promise.withResolvers<StatusOK>();
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('CANCEL_ME', 60), can_revoke: true});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockReturnValue(promise);
        const view = await openCode();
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
        const {promise, resolve} = Promise.withResolvers<MobileQRLoginToken>();
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValue(promise);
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

    test('keeps an older server code hidden and waits for expiry after a cached navigation', async () => {
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue({...makeToken('LEGACY', 60), expires_in: 60});
        const revoke = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
        await openCode();
        fireEvent(window, new PageTransitionEvent('pagehide', {persisted: true}));
        fireEvent(window, new PageTransitionEvent('pageshow', {persisted: true}));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Show my sign-in code'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Generate new code'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Wait for it to expire');
        advance(61_000);
        expect(screen.getByRole('button', {name: 'Generate new code'})).toBeEnabled();
        expect(create).toHaveBeenCalledTimes(1);
        expect(revoke).not.toHaveBeenCalled();
    });

    test.each([true, false])('requires a fresh code after returning from the back/forward cache (already loaded: %s)', async (loaded) => {
        const {promise, resolve} = Promise.withResolvers<MobileQRLoginToken>();
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockReturnValueOnce(promise).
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
        await flush();
        if (loaded) {
            expect(screen.getByText('This code has been cancelled.')).toBeVisible();
        }
        fireEvent.click(screen.getByRole('button', {name: loaded ? 'Generate new code' : 'Show my sign-in code'}));
        await flush();
        if (!loaded) {
            resolve(token);
            await flush();
        }
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,FRESH');
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(revoke).toHaveBeenCalledWith('DISCARDED');
    });

    test.each(['before', 'after'])('conceals the code when leaving the tab %s generation completes', async (timing) => {
        const {promise, resolve} = Promise.withResolvers<MobileQRLoginToken>();
        const create = jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValue(promise);
        renderWithContext(<MobileQRLoginModal/>);

        expect(screen.getByText('Never share this code or a screenshot')).toBeVisible();
        expect(screen.getByText(/sign in as you/)).toBeVisible();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(create).not.toHaveBeenCalled();
        await clickButton('Show my sign-in code');

        if (timing === 'after') {
            resolve(makeToken('HIDDEN', 60));
            await flush();
            expect(screen.getByRole('img')).toHaveAttribute('draggable', 'false');
            expect(screen.getByText('Never share this code or a screenshot')).toBeVisible();
            expect(screen.queryByRole('link')).not.toBeInTheDocument();
        }
        const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        fireEvent(document, new Event('visibilitychange'));
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        hidden.mockReturnValue(false);
        fireEvent(document, new Event('visibilitychange'));
        if (timing === 'before') {
            resolve(makeToken('HIDDEN', 60));
            await flush();
        }
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Show my sign-in code'}));
        expect(screen.getByRole('img')).toBeVisible();
        expect(create).toHaveBeenCalledTimes(1);
    });

    test('shows a loading state, then the QR code, instructions and countdown', async () => {
        const {promise, resolve} = Promise.withResolvers<MobileQRLoginToken>();
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValue(promise);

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

        await openCode();

        const countdown = screen.getByText('Scan within 1:30');
        expect(countdown.closest('[aria-live]')).toBeNull();
        expect(countdown.closest('[role="status"]')).toBeNull();

        advance(5000);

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

        await openCode();

        expect(screen.getByRole('img', {name: 'QR code to sign in to the Bettermost mobile app'})).toBeInTheDocument();
        expect(screen.queryByText('This code has expired.')).not.toBeInTheDocument();
        expect(screen.getByText(/is valid for up to 90 seconds/)).toBeInTheDocument();
        expect(screen.getByText('Scan within 1:30')).toBeInTheDocument();

        advance(5000);

        expect(screen.getByText('Scan within 1:25')).toBeInTheDocument();
    });

    test('hides the QR code when expired and generates a new one on request', async () => {
        const createToken = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockImplementationOnce(async () => makeToken('FIRST', 60)).
            mockImplementationOnce(async () => makeToken('SECOND', 60));

        await openCode();

        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,FIRST');
        expect(screen.getByText(/is valid for up to 60 seconds/)).toBeInTheDocument();

        advance(60_000);

        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('This code has expired.');
        expect(screen.queryByText(/Scan within/)).not.toBeInTheDocument();
        expect(screen.getByText('Never share this code or a screenshot')).toBeInTheDocument();
        expect(screen.queryByText(/is valid for up to 60 seconds/)).not.toBeInTheDocument();

        await clickButton('Generate new code');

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

        await openCode();

        expect(screen.getByRole('alert')).toHaveTextContent("You can't create a sign-in code from this session.");
        expect(screen.queryByRole('button', {name: 'Try again'})).not.toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });

    test('shows a generic error with a retry button for other failures', async () => {
        const createToken = jest.spyOn(Client4, 'createMobileQRLoginToken').
            mockRejectedValueOnce({status_code: 500, message: 'boom'}).
            mockResolvedValueOnce(makeToken('RETRY', 90));

        await openCode();

        expect(screen.getByRole('alert')).toHaveTextContent("We couldn't generate a sign-in code. Try again.");

        await clickButton('Try again');

        expect(createToken).toHaveBeenCalledTimes(2);
        expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,RETRY');
    });

    test('clears its timer on unmount', async () => {
        jest.spyOn(Client4, 'createMobileQRLoginToken').mockResolvedValue(makeToken('QRDATA', 90));

        const setIntervalSpy = jest.spyOn(global, 'setInterval');
        const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

        const {unmount} = renderWithContext(<MobileQRLoginModal/>);
        await clickButton('Show my sign-in code');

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
            await clickButton('Show my sign-in code');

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
            const {promise, resolve: issue} = Promise.withResolvers<MobileQRLoginToken>();
            jest.spyOn(Client4, 'createMobileQRLoginToken').mockReturnValueOnce(promise);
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

        test('keeps retry available when an earlier sign-in arrives after a failed replacement', async () => {
            jest.spyOn(Client4, 'createMobileQRLoginToken').
                mockResolvedValueOnce({...makeToken('FIRST', 60), code_id: 'first', can_revoke: true}).
                mockRejectedValueOnce(new Error('offline')).
                mockResolvedValueOnce(makeToken('SECOND', 60));
            jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue({status_code: 409, server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error'});
            const view = await openCode();
            await clickButton('Cancel code');
            await clickButton('Generate new code');
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: 'first'}));
            });
            expect(screen.getByText(/Signed in on iPhone/)).toBeVisible();
            await clickButton('Back to sign-in');
            await clickButton('Try again');
            expect(screen.getByRole('img')).toHaveAttribute('src', 'data:image/png;base64,SECOND');
        });

        test.each(['during', 'after'])('retains an earlier code’s phone sign-out notice delivered %s replacement', async (delivery) => {
            const {promise, resolve: replace} = Promise.withResolvers<MobileQRLoginToken>();
            const create = jest.spyOn(Client4, 'createMobileQRLoginToken').
                mockResolvedValueOnce({...makeToken('FIRST', 60), code_id: 'first', can_revoke: true}).
                mockReturnValueOnce(promise);
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockRejectedValue({status_code: 409, server_error_id: 'api.user.mobile_qr_login.invalid_token.app_error'});
            const signOut = jest.spyOn(Client4, 'revokeSession').mockResolvedValue({status: 'OK'});
            const view = await openCode();
            await clickButton('Cancel code');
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
            await clickButton('Not you? Sign out that device');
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
            const view = await openCode();
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed(redeemed));
            });

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone');
            expect(screen.getByText(/code from another tab/)).toBeVisible();
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            expect(cancel).not.toHaveBeenCalled();
            await clickButton('Not you? Sign out that device');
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
            const {promise, resolve: finishSignOut} = Promise.withResolvers<StatusOK>();
            const revoke = jest.spyOn(Client4, 'revokeSession').mockReturnValue(promise);
            const create = jest.spyOn(Client4, 'createMobileQRLoginToken');
            if (kind === 'earlier') {
                create.mockResolvedValueOnce({...makeToken('FIRST', 60), code_id: 'first', can_revoke: true});
            }
            create.mockImplementationOnce(async () => ({...makeToken('CURRENT', 60), code_id: 'here', can_revoke: true}));
            const cancel = jest.spyOn(Client4, 'revokeMobileQRLoginToken').mockResolvedValue({status: 'OK'});
            const view = await openCode();
            if (kind === 'earlier') {
                advance(60_000);
                await clickButton('Generate new code');
                cancel.mockClear();
            }
            act(() => {
                view.store.dispatch(mobileQRLoginRedeemed({...redeemed, codeId: kind === 'earlier' ? 'first' : undefined}));
            });
            await clickButton('Not you? Sign out that device');
            expect(revoke).toHaveBeenCalledWith('user1', redeemed.sessionId);
            expect(screen.queryByRole('img')).not.toBeInTheDocument();

            cancel.mockRejectedValueOnce(new Error('offline'));
            fireEvent.click(screen.getByRole('button', {name: 'Cancel code'}));
            expect(screen.getByText('Cancelling code…')).toBeVisible();
            await flush();
            expect(screen.getByRole('alert')).toHaveTextContent('may still work');
            await clickButton('Cancel code');
            expect(cancel.mock.calls).toEqual([['CURRENT'], ['CURRENT']]);
            expect(screen.getByText('This code has been cancelled.')).toBeVisible();
            expect(screen.queryByRole('button', {name: 'Cancel code'})).not.toBeInTheDocument();
            expect(screen.queryByRole('img')).not.toBeInTheDocument();
            // A loading Compass Button stays natively enabled to keep focus, using aria-disabled and aria-busy instead.
            const signOutButton = screen.getByRole('button', {name: /Sign out that device/});
            expect(signOutButton).toHaveAttribute('aria-disabled', 'true');
            expect(signOutButton).toHaveAttribute('aria-busy', 'true');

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
            const view = await openCode();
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
            const view = await openCode();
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
            const view = await openCode();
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
                mockImplementationOnce(async () => makeToken('SECOND', 60));
            const result = await openCode();
            advance(60_000);
            await clickButton('Generate new code');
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

            const result = await openCode();

            advance(60_000);
            await clickButton('Generate new code');
            expect(createToken).toHaveBeenCalledTimes(2);
            expect(screen.getByRole('alert')).toHaveTextContent("We couldn't generate a sign-in code. Try again.");

            await act(async () => {
                result.store.dispatch(mobileQRLoginRedeemed(redeemed));
            });

            expect(screen.getByRole('status')).toHaveTextContent('Signed in on iPhone (iOS 18) just now.');
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeInTheDocument();
        });

        test('Done closes the modal', async () => {
            const {store} = await renderRedeemed();

            fireEvent.click(screen.getByRole('button', {name: 'Done'}));

            expect(store.getState().views.modals.modalState[ModalIdentifiers.MOBILE_QR_LOGIN]).toBeUndefined();
            expect(store.getState().views.mobileQRLogin.redemptions).toEqual({});
        });

        test('signs out the new device and confirms it', async () => {
            const {promise, resolve} = Promise.withResolvers<StatusOK>();
            const revoke = jest.spyOn(Client4, 'revokeSession').mockReturnValue(promise);
            await renderRedeemed();

            await clickButton('Not you? Sign out that device');

            expect(revoke).toHaveBeenCalledTimes(1);
            expect(revoke).toHaveBeenCalledWith('user1', 'new_session');
            // A loading Compass Button stays natively enabled to keep focus, using aria-disabled and aria-busy instead.
            const signOutButton = screen.getByRole('button', {name: /Not you\? Sign out that device/});
            expect(signOutButton).toHaveAttribute('aria-disabled', 'true');
            expect(signOutButton).toHaveAttribute('aria-busy', 'true');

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

            await clickButton('Not you? Sign out that device');

            expect(screen.getByRole('alert')).toHaveTextContent("Couldn't sign out that device. Try again from Profile > Security > View and Log Out of Active Sessions.");
            expect(screen.queryByText('Device signed out.')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Not you? Sign out that device'})).toBeEnabled();

            await clickButton('Not you? Sign out that device');

            expect(revoke).toHaveBeenCalledTimes(2);
            expect(screen.getByText('Device signed out.')).toBeInTheDocument();
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });
    });
});
