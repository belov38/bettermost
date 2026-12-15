// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React from 'react';
import {FormattedMessage, useIntl, type IntlShape} from 'react-intl';

import type {
    AgentDriverKind,
    ProviderUsageLimitsSnapshot,
    ProviderUsageWindow,
} from '@mattermost/types/agent_harness';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function getWindowRemainingPercent(window: ProviderUsageWindow): number {
    if (typeof window.remaining_percent === 'number' && Number.isFinite(window.remaining_percent)) {
        return Math.round(Math.max(0, Math.min(100, window.remaining_percent)));
    }
    const used = typeof window.used_percent === 'number' && Number.isFinite(window.used_percent) ? window.used_percent : 0;
    return Math.round(100 - Math.max(0, Math.min(100, used)));
}

export function formatUsageDuration(ms: number, formatMessage: IntlShape['formatMessage']): string {
    const remaining = Math.max(0, ms);
    const days = Math.floor(remaining / DAY_MS);
    const hours = Math.floor((remaining % DAY_MS) / HOUR_MS);
    const minutes = Math.floor((remaining % HOUR_MS) / MINUTE_MS);
    if (days > 0) {
        return formatMessage(
            {
                id: 'agent_harness.usage_limits.duration_days_hours',
                defaultMessage: '{days}d {hours}h',
                description: 'Compact duration in days and hours until a provider usage limit resets, such as "2d 5h".',
            },
            {days, hours},
        );
    }
    if (hours > 0) {
        return formatMessage(
            {
                id: 'agent_harness.usage_limits.duration_hours_minutes',
                defaultMessage: '{hours}h {minutes}m',
                description: 'Compact duration in hours and minutes until a provider usage limit resets, such as "2h 30m".',
            },
            {hours, minutes},
        );
    }
    return formatMessage(
        {
            id: 'agent_harness.usage_limits.duration_minutes',
            defaultMessage: '{minutes}m',
            description: 'Compact duration in minutes until a provider usage limit resets, such as "15m".',
        },
        {minutes: remaining > 0 ? Math.max(1, minutes) : 0},
    );
}

export function formatUsageResetText(
    resetsAt: string | undefined,
    nowMs: number,
    formatMessage: IntlShape['formatMessage'],
): string | null {
    if (!resetsAt) {
        return null;
    }
    const resetMs = Date.parse(resetsAt);
    if (!Number.isFinite(resetMs) || resetMs <= 0) {
        return null;
    }
    const diffMs = resetMs - nowMs;
    if (diffMs <= 0) {
        return formatMessage({
            id: 'agent_harness.usage_limits.resets_now',
            defaultMessage: 'Resets now',
            description: 'Shown next to a provider usage limit bar when the reset time has arrived.',
        });
    }
    if (diffMs < MINUTE_MS) {
        return formatMessage({
            id: 'agent_harness.usage_limits.resets_momentarily',
            defaultMessage: 'Resets momentarily',
            description: 'Shown next to a provider usage limit bar when the reset is less than a minute away.',
        });
    }
    return formatMessage(
        {
            id: 'agent_harness.usage_limits.resets_in',
            defaultMessage: 'Resets in {duration}',
            description: 'Shown next to a provider usage limit bar indicating time until the limit resets. {duration} is a compact span such as "2h 15m" or "3d 4h".',
        },
        {duration: formatUsageDuration(diffMs, formatMessage)},
    );
}

type WindowGroup = {
    family: string | null;
    windows: ProviderUsageWindow[];
};

function groupUsageWindows(windows: ProviderUsageWindow[]): WindowGroup[] {
    const distinctFamilies = new Set(
        windows.map((w) => w.model_family?.trim()).filter((f): f is string => Boolean(f)),
    );
    if (distinctFamilies.size <= 1) {
        return [{family: null, windows}];
    }
    const groups: WindowGroup[] = [];
    const byFamily = new Map<string, WindowGroup>();
    for (const win of windows) {
        const family = win.model_family?.trim() || '';
        let group = byFamily.get(family);
        if (!group) {
            group = {family: family || null, windows: []};
            byFamily.set(family, group);
            groups.push(group);
        }
        group.windows.push(win);
    }
    return groups;
}

export type ProviderUsageLimitsProps = {
    driverKind: AgentDriverKind;
    usageLimits?: ProviderUsageLimitsSnapshot;
    compact?: boolean;
    nowMs?: number;
};

const ProviderUsageLimits: React.FC<ProviderUsageLimitsProps> = ({
    driverKind,
    usageLimits,
    compact = false,
    nowMs,
}) => {
    const {formatMessage} = useIntl();

    if (!usageLimits) {
        return null;
    }

    const windows = usageLimits.windows ?? [];
    const effectiveNow = nowMs ?? Date.now();

    if (windows.length === 0) {
        if (compact || !usageLimits.unavailable) {
            return null;
        }
        let fallbackMessage: string;
        if (usageLimits.unavailable.reason === 'access_denied') {
            fallbackMessage = formatMessage({
                id: 'agent_harness.usage_limits.access_denied',
                defaultMessage: 'Sign in to view usage limits.',
                description: 'Fallback message in an AI provider card when usage limits require signing in.',
            });
        } else if (usageLimits.unavailable.reason === 'probe_failed') {
            fallbackMessage = formatMessage({
                id: 'agent_harness.usage_limits.probe_failed',
                defaultMessage: 'Couldn’t read usage limits. Re-probe providers to retry.',
                description: 'Fallback message in an AI provider card when reading usage limits failed.',
            });
        } else {
            fallbackMessage = formatMessage({
                id: 'agent_harness.usage_limits.unsupported',
                defaultMessage: 'This account has no subscription usage limits.',
                description: 'Fallback message in an AI provider card when the account does not report subscription usage limits.',
            });
        }

        return (
            <div
                className='AgentSettings__usageLimits AgentSettings__usageLimits--notice'
                data-testid={`agent-provider-usage-notice-${driverKind}`}
            >
                <div className='AgentSettings__detailLabel'>
                    <FormattedMessage
                        id='agent_harness.usage_limits.heading'
                        defaultMessage='Usage limits'
                        description='Section heading for AI agent provider rate-limit and quota windows.'
                    />
                </div>
                <div className='AgentSettings__usageNotice'>
                    {usageLimits.unavailable.message || fallbackMessage}
                </div>
            </div>
        );
    }

    const groups = groupUsageWindows(windows);

    return (
        <div
            className={classNames('AgentSettings__usageLimits', {
                'AgentSettings__usageLimits--compact': compact,
            })}
            data-testid={`agent-provider-usage-${compact ? 'summary' : 'details'}-${driverKind}`}
        >
            {!compact && (
                <div className='AgentSettings__detailLabel'>
                    <FormattedMessage
                        id='agent_harness.usage_limits.heading'
                        defaultMessage='Usage limits'
                        description='Section heading for AI agent provider rate-limit and quota windows.'
                    />
                </div>
            )}
            {groups.map((group) => (
                <div
                    key={group.family ?? '__default__'}
                    className='AgentSettings__usageGroup'
                >
                    {group.family && (
                        <div className='AgentSettings__usageFamilyLabel'>{group.family}</div>
                    )}
                    {group.windows.map((win) => {
                        const remaining = getWindowRemainingPercent(win);
                        const resetText = formatUsageResetText(win.resets_at, effectiveNow, formatMessage);
                        const leftText = formatMessage(
                            {
                                id: 'agent_harness.usage_limits.percent_left',
                                defaultMessage: '{percent}% left',
                                description: 'Remaining quota percentage label for a provider usage window. {percent} is a whole number 0-100.',
                            },
                            {percent: remaining},
                        );
                        const ariaLabel = resetText ? `${win.label}: ${leftText}, ${resetText}` : `${win.label}: ${leftText}`;
                        let tone: 'exhausted' | 'warning' | 'normal' = 'normal';
                        if (remaining <= 0) {
                            tone = 'exhausted';
                        } else if (remaining <= 25) {
                            tone = 'warning';
                        }

                        return (
                            <div
                                key={win.id}
                                className='AgentSettings__usageRow'
                                data-testid={`agent-provider-usage-window-${driverKind}-${win.id}`}
                            >
                                <div className='AgentSettings__usageRowHeader'>
                                    <span className='AgentSettings__usageLabel'>{win.label}</span>
                                    <span className='AgentSettings__usagePercent'>{leftText}</span>
                                </div>
                                <div
                                    className='AgentSettings__usageBarTrack'
                                    role='progressbar'
                                    aria-valuenow={remaining}
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-label={ariaLabel}
                                >
                                    <div
                                        className={classNames('AgentSettings__usageBarFill', {
                                            'AgentSettings__usageBarFill--warning': tone === 'warning',
                                            'AgentSettings__usageBarFill--exhausted': tone === 'exhausted',
                                        })}
                                        style={{width: `${remaining}%`}}
                                    />
                                </div>
                                {resetText && (
                                    <div className='AgentSettings__usageReset'>{resetText}</div>
                                )}
                            </div>
                        );
                    })}
                </div>
            ))}
        </div>
    );
};

export default ProviderUsageLimits;
