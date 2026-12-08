// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentToolCall, AgentTurnItem} from '@mattermost/types/agent_harness';

import {buildWorkLogEntries} from './runtime_request_utils';

describe('runtime_request_utils buildWorkLogEntries', () => {
    test('preserves hyphens and truncates live Codex shell command tool calls cleanly', () => {
        const toolCalls: AgentToolCall[] = [
            {
                id: 'tc-1',
                name: "/bin/bash -lc 'mkdir -p /workspace && cat > /workspace/sales-dashboard.html'",
                status: 3,
                arguments: {},
            },
        ];

        const entries = buildWorkLogEntries([], toolCalls);
        expect(entries).toHaveLength(1);
        expect(entries[0].category).toBe('command');
        expect(entries[0].label).toContain('/bin/bash -lc');
        expect(entries[0].label).toContain('mkdir -p');
        expect(entries[0].label.length).toBeLessThanOrEqual(60);
    });

    test('extracts nested error.message object from failed MCP tool items', () => {
        const stepItems: AgentTurnItem[] = [
            {
                id: 'item-1',
                run_id: 'run-1',
                ordinal: 0,
                native_item_id: 'call-1',
                kind: 'tool_call',
                status: 'failed',
                title: 'bettermost.html_render',
                payload: {
                    error: {
                        message: 'tool call failed for bettermost/html_render: HTTP 401',
                    },
                },
                create_at: 1,
                update_at: 2,
            },
        ];

        const entries = buildWorkLogEntries(stepItems, []);
        expect(entries).toHaveLength(1);
        expect(entries[0].status).toBe('failed');
        expect(entries[0].errorDetail).toBe('tool call failed for bettermost/html_render: HTTP 401');
    });
});
