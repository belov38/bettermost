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

        // "Allow for this thread" submits {decision: 'acceptForSession'}
        const allowThreadBtn = screen.getByTestId('agent-request-allow-thread-req_drawer_approval_1');
        expect(allowThreadBtn).toHaveTextContent('Allow for this thread');
        fireEvent.click(allowThreadBtn);
        await waitFor(() => {
            expect(onRespond).toHaveBeenCalledWith('req_drawer_approval_1', 'approved', {decision: 'acceptForSession'});
        });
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
