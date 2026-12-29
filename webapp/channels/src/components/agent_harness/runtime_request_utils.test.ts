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

    test('extracts redacted command details, exit code, and output for command items', () => {
        const stepItems: AgentTurnItem[] = [
            {
                id: 'item-cmd-1',
                run_id: 'run-1',
                ordinal: 1,
                native_item_id: 'cmd-1',
                kind: 'command',
                status: 'failed',
                title: 'curl -H "Authorization: Bearer secret_tok_999" https://api.example.com',
                payload: {
                    command: 'curl -H "Authorization: Bearer secret_tok_999" https://api.example.com',
                    cwd: '/workspace',
                    exit_code: 22,
                    output: 'HTTP 401\nOPENAI_API_KEY=sk-live-abc1234567890',
                },
                create_at: 1,
                update_at: 2,
            },
        ];

        const entries = buildWorkLogEntries(stepItems, []);
        expect(entries).toHaveLength(1);
        expect(entries[0].category).toBe('command');
        expect(entries[0].commandSummary).toContain('[REDACTED]');
        expect(entries[0].commandSummary).not.toContain('secret_tok_999');
        expect(entries[0].errorDetail).toBe('Exit code 22');
        expect(entries[0].details).toEqual({
            command: 'curl -H "Authorization: Bearer [REDACTED]" https://api.example.com',
            cwd: '/workspace',
            exitCode: 22,
            output: 'HTTP 401\nOPENAI_API_KEY=[REDACTED]',
        });
    });

    test('reconciles lingering running step statuses when parent run is terminal', () => {
        const stepItems: AgentTurnItem[] = [
            {
                id: 'item-running-ok',
                run_id: 'run-1',
                ordinal: 1,
                kind: 'command',
                status: 'running',
                title: 'echo ok',
                payload: {command: 'echo ok'},
                create_at: 1,
                update_at: 2,
            },
            {
                id: 'item-running-nonzero',
                run_id: 'run-1',
                ordinal: 2,
                kind: 'command',
                status: 'running',
                title: 'false',
                payload: {command: 'false', exit_code: 1},
                create_at: 3,
                update_at: 4,
            },
        ];

        const completedEntries = buildWorkLogEntries(stepItems, [], undefined, {runStatus: 'completed'});
        expect(completedEntries[0].status).toBe('completed');
        expect(completedEntries[1].status).toBe('failed');

        const failedEntries = buildWorkLogEntries(stepItems, [], undefined, {runStatus: 'failed'});
        expect(failedEntries[0].status).toBe('failed');
        expect(failedEntries[1].status).toBe('failed');
    });
});
