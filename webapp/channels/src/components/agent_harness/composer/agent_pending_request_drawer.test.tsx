// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, screen, waitFor} from '@testing-library/react';
import React from 'react';

import type {AgentRuntimeRequest} from '@mattermost/types/agent_harness';

import {renderWithContext} from 'tests/react_testing_utils';

import AgentPendingRequestDrawer from './agent_pending_request_drawer';

describe('components/agent_harness/composer/AgentPendingRequestDrawer', () => {
    test('renders human-readable approval summary, collapses technical details behind toggle, and supports Allow for this thread', async () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const approvalReq: AgentRuntimeRequest = {
            id: 'req_drawer_approval_1',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                tool_name: 'shell',
                command: 'python3 build_summary.py --quarter=Q3',
                reason: 'Generate the Q3 executive summary document',
            },
            create_at: 100,
            resolved_at: 0,
        };

        renderWithContext(
            <AgentPendingRequestDrawer
                request={approvalReq}
                onRespond={onRespond}
            />,
        );

        // Plain-English summary shown immediately; technical command collapsed by default
        expect(screen.getByTestId('agent-request-summary-req_drawer_approval_1')).toHaveTextContent(
            'Generate the Q3 executive summary document',
        );
        expect(screen.queryByTestId('agent-request-tech-body-req_drawer_approval_1')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-drawer-command-req_drawer_approval_1')).not.toBeInTheDocument();

        // Clicking "Show technical details" reveals the raw command
        const toggle = screen.getByTestId('agent-request-tech-toggle-req_drawer_approval_1');
        expect(toggle).toHaveTextContent('Show technical details');
        fireEvent.click(toggle);
        expect(toggle).toHaveTextContent('Hide technical details');
        expect(screen.getByTestId('agent-drawer-command-req_drawer_approval_1')).toHaveTextContent(
            'python3 build_summary.py --quarter=Q3',
        );

        expect(screen.getByTestId('agent-request-approve-req_drawer_approval_1')).toHaveTextContent('Allow once');
        const allowThreadBtn = screen.getByTestId('agent-request-allow-thread-req_drawer_approval_1');
        fireEvent.click(allowThreadBtn);
        expect(onRespond).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toHaveTextContent('other pending actions');
        fireEvent.click(screen.getByRole('button', {name: 'Cancel'}));
        expect(onRespond).not.toHaveBeenCalled();
        fireEvent.click(allowThreadBtn);
        fireEvent.click(screen.getByRole('button', {name: 'Allow and change access'}));
        await waitFor(() => {
            expect(onRespond).toHaveBeenCalledWith('req_drawer_approval_1', 'approved', {decision: 'acceptForSession'});
        });
    });

    test.each(['mcp__Sales CRM__send_email', 'mcp::Sales CRM::send_email'])('shows the service, action and recipient for %s before approval', (tool) => {
        const request: AgentRuntimeRequest = {
            id: 'crm',
            agent_thread_id: 'th',
            run_id: 'run',
            kind: 'approval',
            status: 'pending',
            payload: {
                tool_name: tool,
                title: 'Finish report',
                arguments: {to: 'client@example.org', subject: 'March results', body: 'Full message', api_key: 'no-echo'},
            },
            create_at: 100,
            resolved_at: 0,
        };
        renderWithContext(
            <AgentPendingRequestDrawer
                request={request}
                onRespond={jest.fn()}
            />,
        );

        expect(screen.getByText('Sales CRM')).toBeVisible();
        expect(screen.getByText('Send email')).toBeVisible();
        expect(screen.getByText('client@example.org')).toBeVisible();
        expect(screen.getByText('March results')).toBeVisible();
        expect(screen.getByText('Full message')).toBeVisible();
        fireEvent.click(screen.getByTestId('agent-request-tech-toggle-crm'));
        expect(screen.queryByText(/no-echo/)).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-drawer-args-crm')).toHaveTextContent('Full message');
    });

    test('uses the localized approval heading and shows the destination even when the service uses a structured recipient', () => {
        const request: AgentRuntimeRequest = {
            id: 'expense',
            agent_thread_id: 'th',
            run_id: 'run',
            kind: 'approval',
            status: 'pending',
            payload: {
                mcp_server: 'Mail',
                mcp_tool: 'send_email',
                arguments: {
                    to: [{email: 'billing@example.org'}, {address: 'care@example.org'}],
                    cc: ['team@example.org'],
                    body: 'Pay by 31 March',
                    api_key: 'private',
                },
            },
            create_at: 100,
            resolved_at: 0,
        };
        renderWithContext(
            <AgentPendingRequestDrawer
                request={request}
                onRespond={jest.fn()}
            />,
        );
        expect(screen.getByTestId('agent-pending-drawer-toggle')).toHaveTextContent('Approval required');
        expect(screen.getByText('billing@example.org, care@example.org')).toBeVisible();
        expect(screen.getByText('team@example.org')).toBeVisible();
        expect(screen.getByText('Pay by 31 March')).toBeVisible();
        expect(screen.queryByText('private')).not.toBeInTheDocument();
    });

    const mailRequest: AgentRuntimeRequest = {
        id: 'corporate',
        agent_thread_id: 'th',
        run_id: 'run',
        kind: 'approval',
        status: 'pending',
        payload: {
            tool_name: 'mcp__Mail__send_email',
            arguments: {
                message: {
                    subject: 'November invoices',
                    toRecipients: [{emailAddress: {name: 'Ada', address: 'ada@example.org'}}],
                    ccRecipients: [{emailAddress: {address: 'copy@example.org'}}],
                    bccRecipients: [{emailAddress: {address: 'hidden@example.org'}}],
                    body: {contentType: 'Text', content: 'Please check the balance.'},
                    attachments: [{name: 'Act.pdf', contentBytes: 'private-document-bytes'}, {name: 'Totals.xlsx'}],
                    access_token: 'never-echo-this',
                },
            },
        },
        create_at: 100,
        resolved_at: 0,
    };

    test('surfaces the actual addresses, hidden copies, subject and body for a structured mail action', () => {
        renderWithContext(
            <AgentPendingRequestDrawer
                request={mailRequest}
                onRespond={jest.fn()}
            />,
        );
        for (const value of ['ada@example.org', 'copy@example.org', 'hidden@example.org', 'November invoices', 'Please check the balance.', 'Act.pdf', 'Totals.xlsx']) {
            expect(screen.getByText(value, {exact: false})).toBeVisible();
        }
        fireEvent.click(screen.getByTestId('agent-request-tech-toggle-corporate'));
        expect(screen.queryByText(/never-echo-this|private-document-bytes/)).not.toBeInTheDocument();
    });

    test('decodes structured tool arguments once and keeps credentials out of the preview', () => {
        const request = {...mailRequest, payload: {tool_name: 'mcp__Mail__send_email', arguments: JSON.stringify(mailRequest.payload?.arguments)}};
        renderWithContext(
            <AgentPendingRequestDrawer
                request={request}
                onRespond={jest.fn()}
            />,
        );
        expect(screen.getByText('November invoices')).toBeVisible();
        fireEvent.click(screen.getByTestId('agent-request-tech-toggle-corporate'));
        expect(screen.queryByText(/never-echo-this|private-document-bytes/)).not.toBeInTheDocument();
    });

    test.each([
        ['create_event', {
            summary: 'Review expenses',
            attendees: [{email: 'review@example.org'}],
            start: {dateTime: '2026-12-18T11:00:00', timeZone: 'Europe/Berlin'},
            end: {dateTime: '2026-12-18T12:00:00', timeZone: 'Europe/Berlin'},
        }, ['Review expenses', 'review@example.org', '11:00', '12:00', 'Europe/Berlin']],
        ['create_event', {
            summary: 'Settlement',
            start: {dateTime: '2026-12-18T00:15:00+03:00'},
            end: {dateTime: '2026-12-19T01:00:00+03:00'},
        }, ['Dec 18, 2026, 00:15 (UTC+3)', 'Dec 19, 2026, 01:00 (UTC+3)']],
        ['create_task', {
            title: 'Verify statement',
            assignee: {name: 'Alex'},
            due_date: '2026-12-21',
            project: {name: 'North'},
        }, ['Verify statement', 'Alex', 'Dec 21, 2026', 'North']],
    ] as const)('shows who is affected and when before approving %s', (action, args, values) => {
        const request = {...mailRequest, payload: {mcp_server: 'Team', mcp_tool: action, arguments: args}};
        renderWithContext(
            <AgentPendingRequestDrawer
                request={request}
                onRespond={jest.fn()}
            />,
        );
        for (const value of values) {
            expect(screen.getAllByText(value, {exact: false})[0]).toBeVisible();
        }
    });

    test.each([
        {disabled: true},
        {pendingCount: 2},
        {request: {...mailRequest, status: 'rejected' as const}},
        {request: {...mailRequest, payload: {...mailRequest.payload, allows_session: false}}},
    ])('drops an open chat permission dialog if access changes or other actions arrive (%#)', (change) => {
        const onRespond = jest.fn();
        const props = {request: mailRequest, onRespond};
        const {rerender} = renderWithContext(<AgentPendingRequestDrawer {...props}/>);
        fireEvent.click(screen.getByTestId('agent-request-allow-thread-corporate'));
        expect(screen.getByRole('dialog')).toBeVisible();
        rerender(<AgentPendingRequestDrawer {...{...props, ...change}}/>);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(onRespond).not.toHaveBeenCalled();
    });

    test('shows the proposed amount, account and action with a separate service name and no session approval', () => {
        const request: AgentRuntimeRequest = {
            id: 'amount',
            agent_thread_id: 'th',
            run_id: 'run',
            kind: 'approval',
            status: 'pending',
            payload: {
                mcp_server: 'Finance',
                mcp_tool: 'update_invoice',
                allows_session: false,
                arguments: {record_name: 'Invoice 44', amount: 0, currency: 'EUR', credentials: 'Do not include'},
            },
            create_at: 100,
            resolved_at: 0,
        };
        renderWithContext(
            <AgentPendingRequestDrawer
                request={request}
                onRespond={jest.fn()}
            />,
        );
        expect(screen.getByText('0 EUR')).toBeVisible();
        expect(screen.getByText('Invoice 44')).toBeVisible();
        expect(screen.getByText('Update invoice')).toBeVisible();
        expect(screen.queryByTestId('agent-request-allow-thread-amount')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('agent-request-tech-toggle-amount'));
        expect(screen.queryByText(/Do not include/)).not.toBeInTheDocument();
    });

    test('hides Allow for this thread when suppressed by request payload and shows technical arguments fallback', () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const suppressedReq: AgentRuntimeRequest = {
            id: 'req_drawer_suppressed',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'approval',
            status: 'pending',
            payload: {
                tool_name: 'custom_tool',
                arguments: {action: 'reset', target: 'cache'},
                suppress_always_allow: true,
            },
            create_at: 101,
            resolved_at: 0,
        };

        renderWithContext(
            <AgentPendingRequestDrawer
                request={suppressedReq}
                onRespond={onRespond}
            />,
        );

        expect(screen.queryByTestId('agent-request-allow-thread-req_drawer_suppressed')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-drawer-args-req_drawer_suppressed')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('agent-request-tech-toggle-req_drawer_suppressed'));
        expect(screen.getByTestId('agent-drawer-args-req_drawer_suppressed')).toHaveTextContent('"action": "reset"');
    });

    test('never renders legacy plan_review requests as generic approvals', () => {
        const onRespond = jest.fn().mockResolvedValue(null);
        const planReq: AgentRuntimeRequest = {
            id: 'req_drawer_plan_hidden',
            run_id: 'run_1',
            agent_thread_id: 'th_1',
            kind: 'plan_review',
            status: 'pending',
            payload: {plan: 'Step 1: Do something'},
            create_at: 102,
            resolved_at: 0,
        };

        const {container} = renderWithContext(
            <AgentPendingRequestDrawer
                request={planReq}
                onRespond={onRespond}
            />,
        );

        expect(container).toBeEmptyDOMElement();
        expect(screen.queryByTestId('agent-pending-drawer-req_drawer_plan_hidden')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-request-approve-req_drawer_plan_hidden')).not.toBeInTheDocument();
    });
});
