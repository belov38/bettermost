// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Alert} from 'react-native';

import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import HarnessRuntimeRequestCard from './harness_runtime_request_card';

import type {AgentRuntimeRequest} from '@agents/types';

const request: AgentRuntimeRequest = {
    id: 'mail',
    run_id: 'run',
    agent_thread_id: 'chat',
    kind: 'approval',
    status: 'pending',
    create_at: 1,
    resolved_at: 0,
    payload: {
        tool_name: 'mcp__Office__send_email',
        arguments: {
            to: [{name: 'Anna', email: 'anna@example.invalid'}, 'finance@example.invalid'],
            cc: [{address: 'team@example.invalid'}],
            bcc: ['manager@example.invalid'],
            subject: 'Open invoices',
            body: 'Please confirm receipt.',
            api_key: 'sensitive-key',
            nested: {password: 'sensitive-password'},
            url: 'https://user:pass@example.invalid/mail?token=private-token',
        },
        allows_session: false,
    },
};

const respond = jest.fn().mockResolvedValue(null);

function render(overrides: Partial<AgentRuntimeRequest> = {}) {
    return renderWithIntlAndTheme(
        <HarnessRuntimeRequestCard
            request={{...request, ...overrides}}
            onRespond={respond}
        />,
    );
}

describe('action review', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('presents the service, message and recipients before approval, with technical details hidden', async () => {
        const {getByText, queryByTestId, getByTestId} = render();
        for (const value of [
            'Office', 'Send email', 'Anna <anna@example.invalid>, finance@example.invalid', 'team@example.invalid',
            'manager@example.invalid', 'Open invoices', 'Please confirm receipt.', 'https://example.invalid/mail',
        ]) {
            expect(getByText(value)).toBeVisible();
        }
        expect(queryByTestId('agents.harness.request.mail.allow_thread')).toBeNull();
        expect(queryByTestId('agents.harness.request.mail.details.body')).toBeNull();
        fireEvent.press(getByTestId('agents.harness.request.mail.details'));
        const details = getByTestId('agents.harness.request.mail.details.body').props.children;
        expect(details).toContain('manager@example.invalid');
        expect(details).toContain('••••••');
        expect(details).not.toMatch(/sensitive-key|sensitive-password|private-token|user:pass/);
        fireEvent.press(getByTestId('agents.harness.request.mail.details.close'));
        expect(respond).not.toHaveBeenCalled();
        await act(async () => {
            fireEvent.press(getByTestId('agents.harness.request.mail.approve'));
        });
        expect(respond).toHaveBeenCalledWith('mail', 'approved', {decision: 'accept'});
    });

    it('does not present a payment draft as an email draft', () => {
        const {getByText, queryByText} = render({payload: {
            tool_name: 'mcp__Accounts__create_draft',
            arguments: {recipient: 'Example Ltd', amount: 98000, currency: 'RUB', file_name: 'Receipts.xlsx'},
        }});
        for (const value of ['Accounts', 'Create draft', 'Example Ltd', '98000 RUB', 'Receipts.xlsx']) {
            expect(getByText(value)).toBeVisible();
        }
        expect(queryByText(/email/i)).toBeNull();
        expect(respond).not.toHaveBeenCalled();
    });

    it('shows structured email fields and blind copies before a decision', () => {
        const {getByText, queryByText, getByTestId} = render({payload: {
            tool_name: 'mcp__Outlook__send_email',
            arguments: {message: {
                toRecipients: [{emailAddress: {name: 'Anna', address: 'anna@example.invalid'}}],
                ccRecipients: [{emailAddress: {address: 'team@example.invalid'}}],
                bccRecipients: [{emailAddress: {address: 'audit@example.invalid'}}],
                subject: 'July payments',
                attachments: [{name: 'Incoming.xlsx', contentBytes: 'secret-document-content'}],
                body: {contentType: 'Text', content: 'Please confirm the outstanding amount.'},
            }},
            allows_session: false,
        }});
        for (const value of [
            'Outlook', 'Anna <anna@example.invalid>', 'Cc', 'team@example.invalid', 'Bcc',
            'audit@example.invalid', 'July payments', 'Please confirm the outstanding amount.', 'Attachments', 'Incoming.xlsx',
        ]) {
            expect(getByText(value)).toBeVisible();
        }
        expect(queryByText('Allow in this chat')).toBeNull();
        fireEvent.press(getByTestId('agents.harness.request.mail.details'));
        expect(getByTestId('agents.harness.request.mail.details.body').props.children).not.toContain('secret-document-content');
        expect(respond).not.toHaveBeenCalled();
    });

    it('keeps the event time zone, guests and location in the review', () => {
        const {getByText} = render({payload: {
            tool_name: 'mcp__Calendar__create_event',
            arguments: {
                summary: 'July review',
                start: {dateTime: '2026-07-15T09:00:00', timeZone: 'Pacific/Auckland'},
                end: {dateTime: '2026-07-15T09:30:00+12:00'},
                attendees: [{email: 'lead@example.invalid'}],
                location: {displayName: 'Meeting room'},
            },
        }});
        for (const value of ['July review', 'Jul 15, 2026, 09:00 (Pacific/Auckland)', 'Jul 15, 2026, 09:30 (UTC+12)', 'lead@example.invalid', 'Meeting room']) {
            expect(getByText(value)).toBeVisible();
        }
        expect(respond).not.toHaveBeenCalled();
    });

    it('identifies the task owner, project and due date', () => {
        const {getByText} = render({payload: {
            tool_name: 'mcp__Projects__create_task',
            arguments: {title: 'Send report', assignee: {name: 'Anna'}, project: 'Billing', due_date: '2026-07-15'},
        }});
        for (const value of ['Send report', 'Anna', 'Billing', 'Jul 15, 2026']) {
            expect(getByText(value)).toBeVisible();
        }
        expect(respond).not.toHaveBeenCalled();
    });

    it.each([
        {allow_session: false},
        {allows_session: false},
        {suppress_always_allow: true},
        {suppressAlwaysAllowRule: true},
        {supports_session_approval: false},
        {allow_for_thread: false},
    ])('hides persistent permission when the service rejects it', (flag) => {
        const {queryByText, getByText} = render({payload: {tool_name: 'Read', ...flag}});
        expect(queryByText('Allow in this chat')).toBeNull();
        expect(getByText('Allow once')).toBeVisible();
    });

    it('does not persist permission after it was withdrawn while the confirmation was visible', async () => {
        const alert = jest.spyOn(Alert, 'alert');
        try {
            const {getByText, rerender} = render({payload: {...request.payload, allows_session: true}});
            fireEvent.press(getByText('Allow in this chat'));
            const confirm = alert.mock.calls[0][2]?.find((button) => button.text === 'Allow in this chat');
            expect(confirm?.onPress).toBeDefined();
            rerender(
                <HarnessRuntimeRequestCard
                    request={request}
                    onRespond={respond}
                />,
            );
            await act(async () => {
                confirm?.onPress?.();
            });
            expect(respond).not.toHaveBeenCalled();
        } finally {
            alert.mockRestore();
        }
    });

    it('masks credentials split across command arguments in the summary and in the details', () => {
        const {getByTestId, queryByText} = render({payload: {command: ['report', '--token', 'private-value', '--format', 'pdf']}});
        expect(queryByText(/private-value/)).toBeNull();
        fireEvent.press(getByTestId('agents.harness.request.mail.details'));
        const details = getByTestId('agents.harness.request.mail.details.body').props.children;
        expect(details).not.toContain('private-value');
        expect(details).toContain('--format pdf');
    });

    it('describes a failed decision without displaying raw service diagnostics and keeps the choice available', async () => {
        respond.mockResolvedValueOnce('Internal service response');
        const {getByTestId, queryByText, findByText} = render();
        await act(async () => {
            fireEvent.press(getByTestId('agents.harness.request.mail.approve'));
        });
        expect(queryByText('Internal service response')).toBeNull();
        expect(await findByText('Couldn’t send your response. Try again.')).toBeVisible();
        expect(getByTestId('agents.harness.request.mail.approve')).toBeEnabled();
    });

    it.each([
        {answers: {format: {selected: ['Table'], custom: 'Private notes'}}},
        {answers: {format: {answers: ['Table', 'Private notes']}}},
        {selected: ['Table'], custom: 'Private notes'},
    ])('shows previously chosen labels without repeating free-form answers', (response) => {
        const {getByText, queryByText} = render({
            kind: 'user_input',
            status: 'answered',
            payload: {tool_name: 'AskUserQuestion', questions: [{id: 'format', question: 'Which format?', options: [{label: 'Table'}]}]},
            response,
        });
        expect(getByText('Answered')).toBeVisible();
        expect(getByText('Which format?')).toBeVisible();
        expect(getByText('Table')).toBeVisible();
        expect(queryByText(/Private notes|Ask User Question|Send answer/)).toBeNull();
    });

    it('reads encoded arguments and masks credentials inside JSON strings', () => {
        const {getByText, getByTestId} = render({
            payload: {tool_name: 'mcp::Sales::post_message', arguments: JSON.stringify({message: 'Weekly progress', token: 'private-key'})},
        });
        expect(getByText('Sales')).toBeVisible();
        expect(getByText('Weekly progress')).toBeVisible();
        fireEvent.press(getByTestId('agents.harness.request.mail.details'));
        expect(getByTestId('agents.harness.request.mail.details.body').props.children).not.toContain('private-key');
    });

    it.each(['approved', 'rejected', 'expired', 'cancelled'] as const)('does not ask for confirmation after %s', (status) => {
        const {queryByText} = render({status});
        expect(queryByText('Approval required')).toBeNull();
        expect(queryByText('Allow once')).toBeNull();
    });

    it('requires every answer and does not offer unsupported custom responses', async () => {
        const {getByText, queryByTestId, getByTestId} = render({
            kind: 'user_input',
            payload: {questions: [
                {id: 'format', question: 'Choose a format', multi_select: true, allow_free_form: false, options: [{label: 'Table'}, {label: 'Email'}]},
                {id: 'period', question: 'Choose a period', isOther: false, options: [{label: 'December'}]},
            ]},
        });
        expect(queryByTestId('agents.harness.request.mail.custom_input')).toBeNull();
        fireEvent.press(getByText('Table'));
        fireEvent.press(getByText('Email'));
        expect(getByTestId('agents.harness.request.mail.submit')).toBeDisabled();
        fireEvent.press(getByText('December'));
        fireEvent.press(getByTestId('agents.harness.request.mail.submit'));
        await waitFor(() => expect(respond).toHaveBeenCalledWith('mail', 'answered', {
            answers: {format: {selected: ['Table', 'Email']}, period: {selected: ['December']}},
        }));
    });
});
