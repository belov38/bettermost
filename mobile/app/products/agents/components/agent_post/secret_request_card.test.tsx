// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Alert} from 'react-native';

import * as harnessActions from '@agents/actions/remote/harness';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import HarnessRuntimeRequestCard from './harness_runtime_request_card';
import SecretRequestCard, {SecretRequestCardList} from './secret_request_card';

import type {AgentRuntimeRequest, AgentSecretRequest} from '@agents/types';

let mockServerUrl = 'https://secrets-test.bettermost.test';

jest.mock('@context/server', () => ({
    useServerUrl: () => mockServerUrl,
}));

function makeSecretRequest(overrides: Partial<AgentSecretRequest> = {}): AgentSecretRequest {
    return {
        id: 'req_sec_1',
        thread_id: 'th_1',
        run_id: 'run_1',
        owner_user_id: 'user_1',
        secret_name: 'STRIPE_API_KEY',
        title: 'Provide Stripe API Key',
        description: 'Needed to inspect billing metrics',
        field_label: 'API Key',
        placeholder: 'sk_live_...',
        state: 'pending',
        expires_at: Date.now() + 60_000,
        created_at: Date.now() - 1000,
        ...overrides,
    };
}

describe('agents/components/agent_post/secret_request_card & approval session scope', () => {
    beforeEach(() => {
        mockServerUrl = 'https://secrets-test.bettermost.test';
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('masks input, preserves exact untrimmed secret value on submit, and scrubs memory after settling', async () => {
        const submitSpy = jest.spyOn(harnessActions, 'submitHarnessSecretRequest').mockResolvedValue({});
        const onSettled = jest.fn();
        const req = makeSecretRequest();

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <SecretRequestCard
                request={req}
                onSettled={onSettled}
            />,
        );

        const input = getByTestId('agents.secret_request.input.req_sec_1');
        expect(input.props.secureTextEntry).toBe(true);

        fireEvent.press(getByTestId('agents.secret_request.reveal.req_sec_1'));
        expect(getByTestId('agents.secret_request.input.req_sec_1').props.secureTextEntry).toBe(false);

        const exactSecret = '  sk_live_supersecret  ';
        fireEvent.changeText(input, exactSecret);
        fireEvent.press(getByTestId('agents.secret_request.save.req_sec_1'));

        await waitFor(() => {
            expect(submitSpy).toHaveBeenCalledWith(mockServerUrl, 'req_sec_1', exactSecret);
            expect(onSettled).toHaveBeenCalledWith('req_sec_1', 'submitted');
        });
        expect(getByTestId('agents.secret_request.status.req_sec_1')).toBeTruthy();
        expect(queryByTestId('agents.secret_request.input.req_sec_1')).toBeNull();
    });

    test('immediately clears draft and hides reveal on Decline even if the network request fails', async () => {
        const declineSpy = jest.spyOn(harnessActions, 'declineHarnessSecretRequest').mockResolvedValue({error: 'Network error'});
        const req = makeSecretRequest({id: 'req_sec_decline_fail'});

        const {getByTestId} = renderWithIntlAndTheme(
            <SecretRequestCard request={req}/>,
        );

        fireEvent.press(getByTestId('agents.secret_request.reveal.req_sec_decline_fail'));
        fireEvent.changeText(getByTestId('agents.secret_request.input.req_sec_decline_fail'), 'sensitive_draft');
        expect(getByTestId('agents.secret_request.input.req_sec_decline_fail').props.secureTextEntry).toBe(false);

        fireEvent.press(getByTestId('agents.secret_request.cancel.req_sec_decline_fail'));

        await waitFor(() => {
            expect(declineSpy).toHaveBeenCalledWith(mockServerUrl, 'req_sec_decline_fail');
        });
        const inputAfter = getByTestId('agents.secret_request.input.req_sec_decline_fail');
        expect(inputAfter.props.value).toBe('');
        expect(inputAfter.props.secureTextEntry).toBe(true);
    });

    test('calls decline endpoint and settles when declined', async () => {
        const declineSpy = jest.spyOn(harnessActions, 'declineHarnessSecretRequest').mockResolvedValue({});
        const onSettled = jest.fn();
        const req = makeSecretRequest({id: 'req_sec_decline'});

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <SecretRequestCard
                request={req}
                onSettled={onSettled}
            />,
        );

        fireEvent.changeText(getByTestId('agents.secret_request.input.req_sec_decline'), 'draft_value');
        fireEvent.press(getByTestId('agents.secret_request.cancel.req_sec_decline'));

        await waitFor(() => {
            expect(declineSpy).toHaveBeenCalledWith(mockServerUrl, 'req_sec_decline');
            expect(onSettled).toHaveBeenCalledWith('req_sec_decline', 'declined');
        });
        expect(getByTestId('agents.secret_request.status.req_sec_decline')).toBeTruthy();
        expect(queryByTestId('agents.secret_request.input.req_sec_decline')).toBeNull();
    });

    test('blocks submission over non-HTTPS remote server URL', () => {
        mockServerUrl = 'http://insecure.example.com';
        const req = makeSecretRequest({id: 'req_sec_http'});

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <SecretRequestCard request={req}/>,
        );

        expect(getByTestId('agents.secret_request.insecure.req_sec_http')).toBeTruthy();
        expect(queryByTestId('agents.secret_request.input.req_sec_http')).toBeNull();
    });

    test('clears draft and transitions to expired when expires_at passes', () => {
        jest.useFakeTimers();
        try {
            const now = Date.now();
            const req = makeSecretRequest({id: 'req_sec_exp', expires_at: now + 5000});

            const {getByTestId, queryByTestId, unmount} = renderWithIntlAndTheme(
                <SecretRequestCard request={req}/>,
            );

            fireEvent.changeText(getByTestId('agents.secret_request.input.req_sec_exp'), 'sensitive_draft');

            act(() => {
                jest.advanceTimersByTime(5100);
            });

            expect(getByTestId('agents.secret_request.status.req_sec_exp')).toBeTruthy();
            expect(queryByTestId('agents.secret_request.input.req_sec_exp')).toBeNull();
            unmount();
        } finally {
            jest.useRealTimers();
        }
    });

    test('SecretRequestCardList filters requests strictly by runId so earlier runs never duplicate active requests', async () => {
        const reqRun1 = makeSecretRequest({id: 'req_r1', run_id: 'run_1'});
        const reqRun2 = makeSecretRequest({id: 'req_r2', run_id: 'run_2'});
        const fetchSpy = jest.spyOn(harnessActions, 'fetchHarnessSecretRequests').mockResolvedValue({
            data: [reqRun1, reqRun2],
        });

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <SecretRequestCardList
                threadId='th_1'
                runId='run_2'
                active={false}
                enabled={true}
            />,
        );

        await waitFor(() => {
            expect(fetchSpy).toHaveBeenCalledWith(mockServerUrl, 'th_1');
            expect(getByTestId('agents.secret_request.card.req_r2')).toBeTruthy();
        });
        expect(queryByTestId('agents.secret_request.card.req_r1')).toBeNull();
    });

    test('sends acceptForSession only after confirming the broader scope', async () => {
        const alert = jest.spyOn(Alert, 'alert');
        const onRespond = jest.fn().mockResolvedValue(null);
        const approvalReq: AgentRuntimeRequest = {
            id: 'req_app_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {title: 'Run shell command', command: 'ls -la'},
            create_at: 1000,
            resolved_at: 0,
        };

        const {getByTestId} = renderWithIntlAndTheme(
            <HarnessRuntimeRequestCard
                request={approvalReq}
                onRespond={onRespond}
            />,
        );

        fireEvent.press(getByTestId('agents.harness.request.req_app_1.allow_thread'));
        expect(onRespond).not.toHaveBeenCalled();
        expect(alert.mock.calls[0][1]).toContain('other pending requests');
        const confirm = alert.mock.calls[0][2]?.find((button) => button.text === 'Allow in this chat');
        await act(async () => {
            await confirm?.onPress?.();
        });
        alert.mockRestore();

        await waitFor(() => {
            expect(onRespond).toHaveBeenCalledWith('req_app_1', 'approved', {decision: 'acceptForSession'});
        });
    });
});
