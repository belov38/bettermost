// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, screen, waitFor} from '@testing-library/react';
import React from 'react';

import {renderWithContext} from 'tests/react_testing_utils';

import SecretRequestCard, {
    SecretRequestCardList,
    declineSecretRequest,
    fetchPendingSecretRequests,
    submitSecretRequest,
    type AgentSecretRequest,
} from './secret_request_card';

function makeSecretRequest(overrides: Partial<AgentSecretRequest> = {}): AgentSecretRequest {
    return {
        id: 'sreq_abcdef0123456789',
        thread_id: 'thread_1',
        run_id: 'run_1',
        owner_user_id: 'user_alice',
        title: 'Stripe API Key',
        description: 'Needed to verify recent invoice status.',
        field_label: 'Secret key',
        placeholder: 'sk_live_...',
        secret_name: 'STRIPE_API_KEY',
        state: 'pending',
        created_at: 1000,
        expires_at: 901000,
        ...overrides,
    };
}

describe('SecretRequestCard', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
        document.cookie = 'MMCSRF=csrf_test_token_12345; path=/';
    });

    afterEach(() => {
        global.fetch = originalFetch;
        document.cookie = 'MMCSRF=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
        jest.restoreAllMocks();
    });

    test('renders private badge, metadata, masked input, and show/hide toggle', () => {
        renderWithContext(
            <SecretRequestCard
                request={makeSecretRequest()}
                isHttps={true}
            />,
        );

        expect(screen.getByTestId('secret-request-private-badge')).toHaveTextContent('Private · Only visible to you');
        expect(screen.getByText('Stripe API Key')).toBeInTheDocument();
        expect(screen.getByText('Needed to verify recent invoice status.')).toBeInTheDocument();
        expect(screen.getByLabelText('Secret key')).toBeInTheDocument();

        const input = screen.getByTestId('secret-request-input') as HTMLInputElement;
        expect(input.type).toBe('password');
        expect(input.placeholder).toBe('sk_live_...');
        expect(screen.getByTestId('secret-request-submit')).toBeDisabled();

        const toggle = screen.getByTestId('secret-request-toggle-visibility');
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(toggle);
        expect(input.type).toBe('text');
        expect(toggle).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(toggle);
        expect(input.type).toBe('password');
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
    });

    test('disables submit and input on plain HTTP with clear explanation while allowing decline', async () => {
        const onDeclineSecret = jest.fn().mockResolvedValue({status: 'declined'});
        const onResolved = jest.fn();

        renderWithContext(
            <SecretRequestCard
                request={makeSecretRequest()}
                isHttps={false}
                onDeclineSecret={onDeclineSecret}
                onResolved={onResolved}
            />,
        );

        expect(screen.getByTestId('secret-request-https-warning')).toHaveTextContent('HTTPS');
        expect(screen.getByTestId('secret-request-input')).toBeDisabled();
        expect(screen.getByTestId('secret-request-toggle-visibility')).toBeDisabled();
        expect(screen.getByTestId('secret-request-submit')).toBeDisabled();

        fireEvent.click(screen.getByTestId('secret-request-decline'));
        await waitFor(() => {
            expect(onDeclineSecret).toHaveBeenCalledWith('sreq_abcdef0123456789');
            expect(onResolved).toHaveBeenCalledWith('sreq_abcdef0123456789', 'declined');
        });
    });

    test('sends X-CSRF-Token header, preserves input until 200 OK, and scrubs on success', async () => {
        let resolveFetch!: (value: Response) => void;
        const fetchMock = jest.fn(() => new Promise<Response>((resolve) => {
            resolveFetch = resolve;
        }));
        global.fetch = fetchMock as unknown as typeof fetch;

        const onResolved = jest.fn();
        renderWithContext(
            <SecretRequestCard
                request={makeSecretRequest()}
                isHttps={true}
                onResolved={onResolved}
            />,
        );

        const input = screen.getByTestId('secret-request-input') as HTMLInputElement;
        input.value = 'sk_live_top_secret_value';
        fireEvent.input(input);

        const submitBtn = screen.getByTestId('secret-request-submit');
        expect(submitBtn).toBeEnabled();

        fireEvent.click(submitBtn);

        // Input MUST NOT be cleared before server confirms 200 OK.
        expect(input.value).toBe('sk_live_top_secret_value');

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/v4/harness/secret-requests/sreq_abcdef0123456789/submit',
            expect.objectContaining({
                method: 'post',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: expect.objectContaining({
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': 'csrf_test_token_12345',
                }),
                body: JSON.stringify({value: 'sk_live_top_secret_value'}),
            }),
        );

        await act(async () => {
            resolveFetch({
                ok: true,
                status: 200,
                json: async () => ({status: 'submitted'}),
            } as Response);
        });

        await waitFor(() => {
            expect(input.value).toBe('');
            expect(onResolved).toHaveBeenCalledWith('sreq_abcdef0123456789', 'submitted');
            expect(screen.getByTestId('secret-request-resolved-sreq_abcdef0123456789')).toBeInTheDocument();
        });
    });

    test('preserves input and shows error on 403/500 failure so user can retry without retyping, then scrubs on 200 OK', async () => {
        const fetchMock = jest.fn().
            mockResolvedValueOnce({
                ok: false,
                status: 403,
                json: async () => ({message: 'CSRF check failed, please retry.'}),
            } as Response).
            mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({status: 'submitted'}),
            } as Response);
        global.fetch = fetchMock as unknown as typeof fetch;

        const onResolved = jest.fn();
        renderWithContext(
            <SecretRequestCard
                request={makeSecretRequest()}
                isHttps={true}
                onResolved={onResolved}
            />,
        );

        const input = screen.getByTestId('secret-request-input') as HTMLInputElement;
        input.value = 'sk_live_retryable_secret';
        fireEvent.input(input);

        // First attempt fails with 403.
        fireEvent.click(screen.getByTestId('secret-request-submit'));

        await waitFor(() => {
            expect(screen.getByTestId('secret-request-error')).toHaveTextContent('CSRF check failed, please retry.');
        });

        // Input value MUST still be preserved and submit button re-enabled for retry.
        expect(input.value).toBe('sk_live_retryable_secret');
        expect(screen.getByTestId('secret-request-submit')).toBeEnabled();
        expect(onResolved).not.toHaveBeenCalled();

        // Retry succeeds with 200 OK -> scrubs input immediately.
        fireEvent.click(screen.getByTestId('secret-request-submit'));

        await waitFor(() => {
            expect(input.value).toBe('');
            expect(onResolved).toHaveBeenCalledWith('sreq_abcdef0123456789', 'submitted');
            expect(screen.getByTestId('secret-request-resolved-sreq_abcdef0123456789')).toBeInTheDocument();
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('scrubs uncontrolled input on decline and on unmount and sends X-CSRF-Token on decline', async () => {
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({status: 'declined'}),
        } as Response);
        global.fetch = fetchMock as unknown as typeof fetch;

        // 1. Scrub on unmount.
        const {unmount} = renderWithContext(
            <SecretRequestCard
                request={makeSecretRequest()}
                isHttps={true}
            />,
        );
        const unmountInput = screen.getByTestId('secret-request-input') as HTMLInputElement;
        unmountInput.value = 'unsent_secret_value';
        fireEvent.input(unmountInput);
        unmount();
        expect(unmountInput.value).toBe('');

        // 2. Scrub on decline + CSRF header present.
        renderWithContext(
            <SecretRequestCard
                request={makeSecretRequest({id: 'sreq_decline_1'})}
                isHttps={true}
            />,
        );
        const declineInput = screen.getByTestId('secret-request-input') as HTMLInputElement;
        declineInput.value = 'abandoned_secret';
        fireEvent.input(declineInput);

        fireEvent.click(screen.getByTestId('secret-request-decline'));
        expect(declineInput.value).toBe('');

        await waitFor(() => {
            expect(fetchMock).toHaveBeenCalledWith(
                '/api/v4/harness/secret-requests/sreq_decline_1/decline',
                expect.objectContaining({
                    method: 'post',
                    credentials: 'same-origin',
                    cache: 'no-store',
                    headers: expect.objectContaining({
                        'X-Requested-With': 'XMLHttpRequest',
                        'X-CSRF-Token': 'csrf_test_token_12345',
                    }),
                }),
            );
            expect(screen.getByTestId('secret-request-resolved-sreq_decline_1')).toBeInTheDocument();
        });
    });

    test('local API helpers send required CSRF and credential options', async () => {
        const fetchMock = jest.fn().
            mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ([makeSecretRequest()]),
            } as Response).
            mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({status: 'submitted'}),
            } as Response).
            mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({status: 'declined'}),
            } as Response);
        global.fetch = fetchMock as unknown as typeof fetch;

        const list = await fetchPendingSecretRequests('thread_1', '/subpath');
        expect(list).toHaveLength(1);
        expect(fetchMock).toHaveBeenNthCalledWith(
            1,
            '/subpath/api/v4/harness/threads/thread_1/secret-requests',
            expect.objectContaining({
                method: 'get',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: expect.objectContaining({
                    'X-Requested-With': 'XMLHttpRequest',
                }),
            }),
        );

        const sub = await submitSecretRequest('sreq_1', 'val_1', '/subpath');
        expect(sub).toEqual({status: 'submitted'});
        expect(fetchMock).toHaveBeenNthCalledWith(
            2,
            '/subpath/api/v4/harness/secret-requests/sreq_1/submit',
            expect.objectContaining({
                method: 'post',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: expect.objectContaining({
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': 'csrf_test_token_12345',
                }),
            }),
        );

        const dec = await declineSecretRequest('sreq_1', '/subpath');
        expect(dec).toEqual({status: 'declined'});
        expect(fetchMock).toHaveBeenNthCalledWith(
            3,
            '/subpath/api/v4/harness/secret-requests/sreq_1/decline',
            expect.objectContaining({
                method: 'post',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: expect.objectContaining({
                    'X-Requested-With': 'XMLHttpRequest',
                    'X-CSRF-Token': 'csrf_test_token_12345',
                }),
            }),
        );
    });
});

describe('SecretRequestCardList', () => {
    const originalFetch = global.fetch;

    beforeEach(() => {
        document.cookie = 'MMCSRF=csrf_list_token_999; path=/';
    });

    afterEach(() => {
        global.fetch = originalFetch;
        document.cookie = 'MMCSRF=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
        jest.restoreAllMocks();
    });

    test('immediately clears thread_A card on switch to thread_B, ignores stale polls, and never renders or submits mismatched thread cards', async () => {
        const reqA = makeSecretRequest({
            id: 'sreq_thread_a',
            thread_id: 'thread_A',
            title: 'Thread A Stripe Key',
        });

        let resolveThreadBPoll!: (value: Response) => void;
        let resolveStaleThreadAPoll!: (value: Response) => void;

        const fetchMock = jest.fn((url: string) => {
            if (url.includes('/threads/thread_A/secret-requests')) {
                // First poll resolves immediately; subsequent poll stays pending so we can resolve it late after switching.
                if (fetchMock.mock.calls.filter((c) => String(c[0]).includes('thread_A')).length === 1) {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        json: async () => [reqA],
                    } as Response);
                }
                return new Promise<Response>((resolve) => {
                    resolveStaleThreadAPoll = resolve;
                });
            }
            if (url.includes('/threads/thread_B/secret-requests')) {
                return new Promise<Response>((resolve) => {
                    resolveThreadBPoll = resolve;
                });
            }
            return Promise.reject(new Error(`unexpected url: ${url}`));
        });
        global.fetch = fetchMock as unknown as typeof fetch;

        const {rerender} = renderWithContext(
            <SecretRequestCardList
                threadId='thread_A'
                isHttps={true}
                pollIntervalMs={60000}
            />,
        );

        // 1. thread_A card loads and renders.
        await waitFor(() => {
            expect(screen.getByTestId('secret-request-card-sreq_thread_a')).toBeInTheDocument();
        });

        // 2. Switch to thread_B while thread_B poll is still slow/pending -> thread_A card MUST disappear IMMEDIATELY!
        rerender(
            <SecretRequestCardList
                threadId='thread_B'
                isHttps={true}
                pollIntervalMs={60000}
            />,
        );

        expect(screen.queryByTestId('secret-request-card-sreq_thread_a')).not.toBeInTheDocument();
        expect(screen.queryByTestId('secret-request-card-list')).not.toBeInTheDocument();

        // 3. Even if thread_B's poll FAILS with 500, thread_A's card MUST remain gone (never resurrected).
        await act(async () => {
            resolveThreadBPoll({
                ok: false,
                status: 500,
                json: async () => ({message: 'server error'}),
            } as Response);
        });

        expect(screen.queryByTestId('secret-request-card-sreq_thread_a')).not.toBeInTheDocument();
        expect(screen.queryByTestId('secret-request-card-list')).not.toBeInTheDocument();

        // 4. Switch to thread_C where server mistakenly returns a card tagged with thread_A alongside thread_C ->
        //    ONLY thread_C's card is rendered; thread_A's card is strictly filtered out.
        const reqC = makeSecretRequest({
            id: 'sreq_thread_c',
            thread_id: 'thread_C',
            title: 'Thread C Key',
        });
        fetchMock.mockImplementationOnce(() => Promise.resolve({
            ok: true,
            status: 200,
            json: async () => [reqA, reqC],
        } as Response));

        rerender(
            <SecretRequestCardList
                threadId='thread_C'
                isHttps={true}
                pollIntervalMs={60000}
            />,
        );

        await waitFor(() => {
            expect(screen.getByTestId('secret-request-card-sreq_thread_c')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('secret-request-card-sreq_thread_a')).not.toBeInTheDocument();

        // Verify stale poll callback (if captured) cannot pollute active thread.
        if (resolveStaleThreadAPoll) {
            await act(async () => {
                resolveStaleThreadAPoll({
                    ok: true,
                    status: 200,
                    json: async () => [reqA],
                } as Response);
            });
            expect(screen.queryByTestId('secret-request-card-sreq_thread_a')).not.toBeInTheDocument();
        }
    });

    test('ignores late in-flight thread_A poll resolving after switching to thread_B', async () => {
        const reqA = makeSecretRequest({
            id: 'sreq_late_a',
            thread_id: 'thread_A',
            title: 'Late Thread A Key',
        });

        let resolveThreadAPoll!: (value: Response) => void;
        const fetchMock = jest.fn((url: string) => {
            if (url.includes('/threads/thread_A/secret-requests')) {
                return new Promise<Response>((resolve) => {
                    resolveThreadAPoll = resolve;
                });
            }
            if (url.includes('/threads/thread_B/secret-requests')) {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => [],
                } as Response);
            }
            return Promise.reject(new Error(`unexpected url: ${url}`));
        });
        global.fetch = fetchMock as unknown as typeof fetch;

        const {rerender} = renderWithContext(
            <SecretRequestCardList
                threadId='thread_A'
                isHttps={true}
                pollIntervalMs={60000}
            />,
        );

        // Immediately switch to thread_B before thread_A's poll resolves.
        rerender(
            <SecretRequestCardList
                threadId='thread_B'
                isHttps={true}
                pollIntervalMs={60000}
            />,
        );

        // Now resolve thread_A's stale in-flight poll.
        await act(async () => {
            resolveThreadAPoll({
                ok: true,
                status: 200,
                json: async () => [reqA],
            } as Response);
        });

        // thread_A's card MUST NEVER appear while viewing thread_B!
        expect(screen.queryByTestId('secret-request-card-sreq_late_a')).not.toBeInTheDocument();
        expect(screen.queryByTestId('secret-request-card-list')).not.toBeInTheDocument();
    });
});
