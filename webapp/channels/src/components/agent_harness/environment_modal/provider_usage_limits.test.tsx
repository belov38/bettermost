// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {createIntl} from 'react-intl';

import type {ProviderUsageLimitsSnapshot} from '@mattermost/types/agent_harness';

import ProviderUsageLimits, {formatUsageDuration} from 'components/agent_harness/environment_modal/provider_usage_limits';

import {renderWithContext, screen} from 'tests/react_testing_utils';

describe('components/agent_harness/ProviderUsageLimits', () => {
    const fixedNow = Date.parse('2026-12-15T10:00:00.000Z');

    test('formats durations in plain compact words', () => {
        const {formatMessage} = createIntl({locale: 'en', messages: {}});
        expect(formatUsageDuration(30_000, formatMessage)).toBe('1m');
        expect(formatUsageDuration(15 * 60_000, formatMessage)).toBe('15m');
        expect(formatUsageDuration(((2 * 60) + 30) * 60_000, formatMessage)).toBe('2h 30m');
        expect(formatUsageDuration(((2 * 24) + 5) * 60 * 60_000, formatMessage)).toBe('2d 5h');
    });

    test('renders grouped Antigravity windows by model family with remaining percent and reset time', () => {
        const snapshot: ProviderUsageLimitsSnapshot = {
            checked_at: '2026-12-15T10:00:00.000Z',
            windows: [
                {
                    id: 'gemini-5h',
                    kind: 'session',
                    label: 'Session',
                    model_family: 'Gemini',
                    used_percent: 28,
                    remaining_percent: 72,
                    resets_at: '2026-12-15T12:30:00.000Z',
                    window_duration_mins: 300,
                },
                {
                    id: '3p-weekly',
                    kind: 'weekly',
                    label: 'Claude and GPT weekly',
                    model_family: 'Claude and GPT',
                    used_percent: 100,
                    remaining_percent: 0,
                    resets_at: '2026-12-17T10:00:00.000Z',
                    window_duration_mins: 10080,
                },
            ],
        };

        renderWithContext(
            <ProviderUsageLimits
                driverKind='antigravity'
                usageLimits={snapshot}
                nowMs={fixedNow}
            />,
        );

        expect(screen.getByText('Usage limits')).toBeInTheDocument();
        expect(screen.getByText('Gemini')).toBeInTheDocument();
        expect(screen.getByText('Claude and GPT')).toBeInTheDocument();
        expect(screen.getByText('72% left')).toBeInTheDocument();
        expect(screen.getByText('Resets in 2h 30m')).toBeInTheDocument();
        expect(screen.getByText('0% left')).toBeInTheDocument();
        expect(screen.getByText('Resets in 2d 0h')).toBeInTheDocument();

        const bars = screen.getAllByRole('progressbar');
        expect(bars).toHaveLength(2);
        expect(bars[0]).toHaveAttribute('aria-valuenow', '72');
        expect(bars[1]).toHaveAttribute('aria-valuenow', '0');
    });

    test('renders unavailable notice in detailed view and hides it in compact summary view', () => {
        const unsupported: ProviderUsageLimitsSnapshot = {
            checked_at: '2026-12-15T10:00:00.000Z',
            windows: [],
            unavailable: {
                reason: 'unsupported',
                message: 'API key connections do not have subscription usage limits.',
            },
        };

        const {rerender} = renderWithContext(
            <ProviderUsageLimits
                driverKind='codex'
                usageLimits={unsupported}
                compact={true}
                nowMs={fixedNow}
            />,
        );
        expect(screen.queryByTestId('agent-provider-usage-notice-codex')).not.toBeInTheDocument();

        rerender(
            <ProviderUsageLimits
                driverKind='codex'
                usageLimits={unsupported}
                compact={false}
                nowMs={fixedNow}
            />,
        );
        expect(screen.getByTestId('agent-provider-usage-notice-codex')).toHaveTextContent(
            'API key connections do not have subscription usage limits.',
        );

        const failed: ProviderUsageLimitsSnapshot = {
            checked_at: '2026-12-15T10:00:00.000Z',
            windows: [],
            unavailable: {
                reason: 'probe_failed',
            },
        };
        rerender(
            <ProviderUsageLimits
                driverKind='codex'
                usageLimits={failed}
                compact={false}
                nowMs={fixedNow}
            />,
        );
        expect(screen.getByTestId('agent-provider-usage-notice-codex')).toHaveTextContent(
            'Couldn’t read usage limits. Re-probe providers to retry.',
        );
    });
});
