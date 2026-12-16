// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {IntlShape} from 'react-intl';

import {getIntl} from 'utils/i18n';

export type SchedulePresetKind = 'daily' | 'weekdays' | 'weekly' | 'interval' | 'custom';

export type ScheduleWeekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type SchedulePresetValue = {
    kind: SchedulePresetKind;
    hour: number;
    minute: number;
    weekday: ScheduleWeekday;
    intervalSeconds: number;
    customCron: string;
};

export type ScheduleTimingInput = {
    cron_expr?: string;
    interval_seconds?: number;
};

export type ScheduleTimingPayload = {
    cron_expr: string;
    interval_seconds: number;
};

export type CronValidationResult = {
    code?: 'min_interval';
    valid: boolean;
    error?: string;
};

export const MIN_SCHEDULE_INTERVAL_SECONDS = 300;

export const INTERVAL_PRESET_OPTIONS: Array<{seconds: number; label: string}> = [
    {seconds: 3600, label: 'Every 1 hour'},
    {seconds: 7200, label: 'Every 2 hours'},
    {seconds: 14400, label: 'Every 4 hours'},
    {seconds: 21600, label: 'Every 6 hours'},
    {seconds: 43200, label: 'Every 12 hours'},
];

export const WEEKDAY_OPTIONS: Array<{value: ScheduleWeekday; label: string; shortLabel: string}> = [
    {value: 1, label: 'Monday', shortLabel: 'Mon'},
    {value: 2, label: 'Tuesday', shortLabel: 'Tue'},
    {value: 3, label: 'Wednesday', shortLabel: 'Wed'},
    {value: 4, label: 'Thursday', shortLabel: 'Thu'},
    {value: 5, label: 'Friday', shortLabel: 'Fri'},
    {value: 6, label: 'Saturday', shortLabel: 'Sat'},
    {value: 0, label: 'Sunday', shortLabel: 'Sun'},
];

const CRON_MONTH_NAMES: Record<string, number> = {
    JAN: 1,
    FEB: 2,
    MAR: 3,
    APR: 4,
    MAY: 5,
    JUN: 6,
    JUL: 7,
    AUG: 8,
    SEP: 9,
    OCT: 10,
    NOV: 11,
    DEC: 12,
};

const CRON_DOW_NAMES: Record<string, number> = {
    SUN: 0,
    MON: 1,
    TUE: 2,
    WED: 3,
    THU: 4,
    FRI: 5,
    SAT: 6,
};

export function createDefaultPreset(): SchedulePresetValue {
    return {
        kind: 'weekdays',
        hour: 9,
        minute: 0,
        weekday: 1,
        intervalSeconds: 14400,
        customCron: '0 9 * * 1-5',
    };
}

export function padTwo(value: number): string {
    return String(Math.max(0, Math.floor(value))).padStart(2, '0');
}

export function formatTimeHHMM(hour: number, minute: number): string {
    return `${padTwo(hour)}:${padTwo(minute)}`;
}

export function parseTimeHHMM(value: string): {hour: number; minute: number} | null {
    const match = (/^(\d{1,2}):(\d{2})$/).exec(value.trim());
    if (!match) {
        return null;
    }
    const hour = Number.parseInt(match[1], 10);
    const minute = Number.parseInt(match[2], 10);
    if (Number.isNaN(hour) || Number.isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return null;
    }
    return {hour, minute};
}

function clampInt(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) {
        return min;
    }
    return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Converts a friendly UI preset into the backend `cron_expr` / `interval_seconds` payload.
 */
export function presetToScheduleTiming(preset: SchedulePresetValue): ScheduleTimingPayload {
    const hour = clampInt(preset.hour, 0, 23);
    const minute = clampInt(preset.minute, 0, 59);
    const weekday = clampInt(preset.weekday, 0, 6) as ScheduleWeekday;

    switch (preset.kind) {
    case 'daily':
        return {cron_expr: `${minute} ${hour} * * *`, interval_seconds: 0};
    case 'weekdays':
        return {cron_expr: `${minute} ${hour} * * 1-5`, interval_seconds: 0};
    case 'weekly':
        return {cron_expr: `${minute} ${hour} * * ${weekday}`, interval_seconds: 0};
    case 'interval':
        return {
            cron_expr: '',
            interval_seconds: Math.max(MIN_SCHEDULE_INTERVAL_SECONDS, Math.floor(preset.intervalSeconds || 3600)),
        };
    case 'custom':
        return {cron_expr: preset.customCron.trim(), interval_seconds: 0};
    default:
        return {cron_expr: `${minute} ${hour} * * 1-5`, interval_seconds: 0};
    }
}

function parseSingleInt(raw: string, min: number, max: number): number | null {
    if (!(/^\d+$/).test(raw)) {
        return null;
    }
    const v = Number.parseInt(raw, 10);
    if (v < min || v > max) {
        return null;
    }
    return v;
}

function parseSingleWeekday(raw: string): ScheduleWeekday | null {
    const upper = raw.trim().toUpperCase();
    if (upper in CRON_DOW_NAMES) {
        return CRON_DOW_NAMES[upper] as ScheduleWeekday;
    }
    const num = parseSingleInt(upper, 0, 7);
    if (num === null) {
        return null;
    }
    return (num === 7 ? 0 : num) as ScheduleWeekday;
}

function parseEveryDurationSeconds(rawDuration: string): number | null {
    const trimmed = rawDuration.trim();
    if (!trimmed) {
        return null;
    }
    const tokenRe = /(\d+)(h|m|s)/gi;
    let totalSeconds = 0;
    let consumed = 0;
    let match = tokenRe.exec(trimmed);
    while (match !== null) {
        if (match.index !== consumed) {
            return null;
        }
        const amount = Number.parseInt(match[1], 10);
        const unit = match[2].toLowerCase();
        if (unit === 'h') {
            totalSeconds += amount * 3600;
        } else if (unit === 'm') {
            totalSeconds += amount * 60;
        } else {
            totalSeconds += amount;
        }
        consumed = tokenRe.lastIndex;
        match = tokenRe.exec(trimmed);
    }
    if (consumed !== trimmed.length || totalSeconds <= 0) {
        return null;
    }
    return totalSeconds;
}

/**
 * Reverse-maps a backend schedule (`cron_expr` or `interval_seconds`) back into a friendly UI preset.
 */
export function scheduleTimingToPreset(timing: ScheduleTimingInput): SchedulePresetValue {
    const defaults = createDefaultPreset();
    const intervalSeconds = timing.interval_seconds ?? 0;
    const rawCron = (timing.cron_expr ?? '').trim();

    if (intervalSeconds > 0 && !rawCron) {
        return {
            ...defaults,
            kind: 'interval',
            intervalSeconds,
        };
    }

    const lower = rawCron.toLowerCase();
    if (lower === '@daily' || lower === '@midnight') {
        return {
            ...defaults,
            kind: 'daily',
            hour: 0,
            minute: 0,
            customCron: '0 0 * * *',
        };
    }
    if (lower === '@weekly') {
        return {
            ...defaults,
            kind: 'weekly',
            hour: 0,
            minute: 0,
            weekday: 0,
            customCron: '0 0 * * 0',
        };
    }
    if (lower === '@hourly') {
        return {
            ...defaults,
            kind: 'custom',
            customCron: rawCron,
        };
    }
    if (lower.startsWith('@every ')) {
        const secs = parseEveryDurationSeconds(rawCron.slice('@every '.length));
        if (secs !== null && secs >= MIN_SCHEDULE_INTERVAL_SECONDS) {
            return {
                ...defaults,
                kind: 'interval',
                intervalSeconds: secs,
                customCron: rawCron,
            };
        }
    }

    const fields = rawCron.split(/\s+/).filter(Boolean);
    if (fields.length === 5) {
        const [minField, hourField, domField, monthField, dowField] = fields;
        const minute = parseSingleInt(minField, 0, 59);
        const hour = parseSingleInt(hourField, 0, 23);

        if (minute !== null && hour !== null && domField === '*' && monthField === '*') {
            if (dowField === '*') {
                return {
                    ...defaults,
                    kind: 'daily',
                    hour,
                    minute,
                    customCron: rawCron,
                };
            }
            const dowUpper = dowField.toUpperCase();
            if (dowUpper === '1-5' || dowUpper === 'MON-FRI') {
                return {
                    ...defaults,
                    kind: 'weekdays',
                    hour,
                    minute,
                    customCron: rawCron,
                };
            }
            const singleDow = parseSingleWeekday(dowField);
            if (singleDow !== null) {
                return {
                    ...defaults,
                    kind: 'weekly',
                    hour,
                    minute,
                    weekday: singleDow,
                    customCron: rawCron,
                };
            }
        }
    }

    return {
        ...defaults,
        kind: 'custom',
        customCron: rawCron || defaults.customCron,
    };
}

function parseCronAtom(raw: string, minVal: number, maxVal: number, names?: Record<string, number>): number | null {
    const upper = raw.trim().toUpperCase();
    if (names && upper in names) {
        return names[upper];
    }
    return parseSingleInt(upper, minVal, maxVal);
}

function parseCronFieldValues(
    field: string,
    minVal: number,
    maxVal: number,
    names?: Record<string, number>,
    wrapSevenToZero = false,
): {values: number[]; error?: string} {
    if (!field) {
        return {values: [], error: 'empty field'};
    }
    const set = new Set<number>();
    const parts = field.split(',');

    for (const part of parts) {
        if (!part) {
            return {values: [], error: 'empty list entry'};
        }
        let step = 1;
        let rangePart = part;
        const slashIdx = part.indexOf('/');
        if (slashIdx >= 0) {
            rangePart = part.slice(0, slashIdx);
            const stepStr = part.slice(slashIdx + 1);
            if (!(/^\d+$/).test(stepStr)) {
                return {values: [], error: `invalid step "${stepStr}"`};
            }
            step = Number.parseInt(stepStr, 10);
            if (step <= 0) {
                return {values: [], error: `invalid step "${stepStr}"`};
            }
        }

        let start: number;
        let end: number;
        if (rangePart === '*') {
            start = minVal;
            end = wrapSevenToZero && maxVal === 7 ? 6 : maxVal;
        } else if (rangePart.includes('-')) {
            const bounds = rangePart.split('-');
            if (bounds.length !== 2) {
                return {values: [], error: `invalid range "${rangePart}"`};
            }
            const parsedStart = parseCronAtom(bounds[0], minVal, maxVal, names);
            const parsedEnd = parseCronAtom(bounds[1], minVal, maxVal, names);
            if (parsedStart === null || parsedEnd === null) {
                return {values: [], error: `invalid range "${rangePart}"`};
            }
            start = parsedStart;
            end = parsedEnd;
            if (wrapSevenToZero && end === 0 && start > 0) {
                end = 7;
            }
            if (start > end) {
                return {values: [], error: `range start ${start} exceeds end ${end}`};
            }
        } else {
            const single = parseCronAtom(rangePart, minVal, maxVal, names);
            if (single === null) {
                return {values: [], error: `invalid value "${rangePart}"`};
            }
            start = single;
            if (slashIdx >= 0) {
                end = wrapSevenToZero && maxVal === 7 ? 6 : maxVal;
            } else {
                end = single;
            }
        }

        for (let v = start; v <= end; v += step) {
            set.add(wrapSevenToZero && v === 7 ? 0 : v);
        }
    }

    if (set.size === 0) {
        return {values: [], error: 'no matching values'};
    }
    return {values: Array.from(set).sort((a, b) => a - b)};
}

function hasSubFiveMinuteSpacing(minutes: number[], hours: number[]): boolean {
    if (minutes.length >= 2) {
        for (let i = 1; i < minutes.length; i++) {
            if (minutes[i] - minutes[i - 1] < 5) {
                return true;
            }
        }
    }

    // Check hour-boundary wrap when consecutive hours are both active (e.g., 58 -> next hour 01 = 3m).
    if (minutes.length >= 1 && hours.length >= 2) {
        const hourSet = new Set(hours);
        const hasConsecutiveHours = hours.some((h) => hourSet.has((h + 1) % 24));
        if (hasConsecutiveHours) {
            const wrapGap = (60 - minutes[minutes.length - 1]) + minutes[0];
            if (wrapGap < 5) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Validates a 5-field cron expression (or standard shorthand descriptor) including
 * the 5-minute minimum cadence guardrail enforced by the server.
 */
export function validateCronExpression(rawExpr: string): CronValidationResult {
    const expr = rawExpr.trim();
    if (!expr) {
        return {valid: false, error: 'Enter a 5-field cron expression (e.g., 0 9 * * 1-5).'};
    }

    const lower = expr.toLowerCase();
    if (lower === '@hourly' || lower === '@daily' || lower === '@midnight' || lower === '@weekly' || lower === '@monthly') {
        return {valid: true};
    }
    if (lower.startsWith('@every ')) {
        const secs = parseEveryDurationSeconds(expr.slice('@every '.length));
        if (secs === null) {
            return {valid: false, error: 'Invalid @every duration (example: @every 30m or @every 2h).'};
        }
        if (secs < MIN_SCHEDULE_INTERVAL_SECONDS) {
            return {valid: false, code: 'min_interval', error: 'Schedule interval must be at least 5 minutes.'};
        }
        return {valid: true};
    }
    if (lower.startsWith('@')) {
        return {valid: false, error: `Unsupported schedule descriptor "${expr}".`};
    }

    const fields = expr.split(/\s+/);
    if (fields.length !== 5) {
        return {valid: false, error: `Expected 5 fields (minute hour day month weekday), got ${fields.length}.`};
    }

    const minRes = parseCronFieldValues(fields[0], 0, 59);
    if (minRes.error) {
        return {valid: false, error: `Minute field: ${minRes.error}.`};
    }
    const hourRes = parseCronFieldValues(fields[1], 0, 23);
    if (hourRes.error) {
        return {valid: false, error: `Hour field: ${hourRes.error}.`};
    }
    const domRes = parseCronFieldValues(fields[2], 1, 31);
    if (domRes.error) {
        return {valid: false, error: `Day-of-month field: ${domRes.error}.`};
    }
    const monthRes = parseCronFieldValues(fields[3], 1, 12, CRON_MONTH_NAMES);
    if (monthRes.error) {
        return {valid: false, error: `Month field: ${monthRes.error}.`};
    }
    const dowRes = parseCronFieldValues(fields[4], 0, 7, CRON_DOW_NAMES, true);
    if (dowRes.error) {
        return {valid: false, error: `Weekday field: ${dowRes.error}.`};
    }

    // Reject impossible calendar dates like Feb 30/31 or Apr 31 when DOW is wildcard.
    const maxDaysPerMonth: Record<number, number> = {
        1: 31,
        2: 29,
        3: 31,
        4: 30,
        5: 31,
        6: 30,
        7: 31,
        8: 31,
        9: 30,
        10: 31,
        11: 30,
        12: 31,
    };
    if (fields[4] === '*') {
        const hasValidCalendarDay = monthRes.values.some((m) =>
            domRes.values.some((d) => d <= maxDaysPerMonth[m]),
        );
        if (!hasValidCalendarDay) {
            return {valid: false, error: 'That month and day combination never occurs on the calendar.'};
        }
    }

    if (hasSubFiveMinuteSpacing(minRes.values, hourRes.values)) {
        return {valid: false, code: 'min_interval', error: 'Schedule runs must be at least 5 minutes apart.'};
    }

    return {valid: true};
}

// The scheduler stores its clock in UTC. Show the next actual local date
// separately so a timezone conversion cannot silently change a saved weekday.
export function nextScheduleTime(preset: SchedulePresetValue, now = new Date()): Date | undefined {
    if (preset.kind === 'custom' || preset.kind === 'interval') {
        return undefined;
    }
    const next = new Date(now);
    next.setUTCHours(preset.hour, preset.minute, 0, 0);
    for (let offset = 0; offset <= 7; offset++) {
        const day = next.getUTCDay();
        const matches = preset.kind === 'daily' ||
            (preset.kind === 'weekdays' && day > 0 && day < 6) ||
            (preset.kind === 'weekly' && day === preset.weekday);
        if (matches && next > now) {
            return next;
        }
        next.setUTCDate(next.getUTCDate() + 1);
    }
    return undefined;
}

export function formatIntervalHuman(seconds: number, {formatMessage}: IntlShape = getIntl()): string {
    if (seconds <= 0) {
        return formatMessage({id: 'agent_harness.schedules.custom_interval', defaultMessage: 'Custom interval', description: 'Unspecified recurring agent schedule interval'});
    }
    if (seconds % 86400 === 0) {
        return formatMessage({
            id: 'agent_harness.schedules.every_day',
            defaultMessage: '{count, plural, one {Every day} other {Every # days}}',
            description: 'Agent schedule repeating after a number of days',
        }, {count: seconds / 86400});
    }
    if (seconds % 3600 === 0) {
        return formatMessage({
            id: 'agent_harness.schedules.every_hour',
            defaultMessage: '{count, plural, one {Every hour} other {Every # hours}}',
            description: 'Agent schedule repeating after a number of hours',
        }, {count: seconds / 3600});
    }
    if (seconds % 60 === 0) {
        return formatMessage({
            id: 'agent_harness.schedules.every_minute',
            defaultMessage: '{count, plural, one {Every minute} other {Every # minutes}}',
            description: 'Agent schedule repeating after a number of minutes',
        }, {count: seconds / 60});
    }
    return formatMessage({
        id: 'agent_harness.schedules.every_second',
        defaultMessage: '{count, plural, one {Every second} other {Every # seconds}}',
        description: 'Agent schedule repeating after a number of seconds',
    }, {count: seconds});
}

// 1 January 2023 was a Sunday. Schedule weekdays follow the same 0–6 indexing.
export function weekdayLabel(day: ScheduleWeekday, intl: IntlShape): string {
    return intl.formatDate(Date.UTC(2023, 0, 1 + day), {weekday: 'long', timeZone: 'UTC'});
}

export function formatScheduleHuman(schedule: ScheduleTimingInput, intl: IntlShape = getIntl()): string {
    const {formatMessage} = intl;
    const monthly = (day: number, time: string) => formatMessage({
        id: 'agent_harness.schedules.monthly',
        defaultMessage: 'Monthly on day {day} at {time} UTC',
        description: 'Day of the month and fixed UTC time of an agent task',
    }, {day, time});
    const intervalSeconds = schedule.interval_seconds ?? 0;
    const rawCron = (schedule.cron_expr ?? '').trim();

    if (intervalSeconds > 0 && !rawCron) {
        return formatIntervalHuman(intervalSeconds, intl);
    }

    if (!rawCron) {
        return formatMessage({id: 'agent_harness.schedules.not_scheduled', defaultMessage: 'Not scheduled', description: 'Agent task without a set time'});
    }

    const lower = rawCron.toLowerCase();
    if (lower === '@hourly') {
        return formatIntervalHuman(3600, intl);
    }
    if (lower === '@monthly') {
        return monthly(1, '00:00');
    }

    const preset = scheduleTimingToPreset(schedule);
    if (preset.kind === 'interval') {
        return formatIntervalHuman(preset.intervalSeconds, intl);
    }
    const time = formatTimeHHMM(preset.hour, preset.minute);
    if (preset.kind === 'daily') {
        return formatMessage({
            id: 'agent_harness.schedules.daily_at',
            defaultMessage: 'Every day at {time} UTC',
            description: 'Daily agent task timing',
        }, {time});
    }
    if (preset.kind === 'weekdays') {
        return formatMessage({
            id: 'agent_harness.schedules.weekdays_at',
            defaultMessage: 'Weekdays at {time} UTC',
            description: 'Agent task on Monday through Friday at this UTC time',
        }, {time});
    }
    if (preset.kind === 'weekly') {
        return formatMessage({
            id: 'agent_harness.schedules.every_week',
            defaultMessage: 'Every {weekday} at {time} UTC',
            description: 'Weekly schedule with the full localized weekday name',
        }, {time, weekday: weekdayLabel(preset.weekday, intl)});
    }

    // Friendly formatting for common custom 5-field expressions like `*/15 * * * *` or `0 9 1 * *`.
    const fields = rawCron.split(/\s+/);
    if (fields.length === 5) {
        const [minField, hourField, domField, monthField, dowField] = fields;
        if (minField === '0' && hourField === '*' && domField === '*' && monthField === '*' && dowField === '*') {
            return formatIntervalHuman(3600, intl);
        }
        const stepMinMatch = (/^\*\/(\d+)$/).exec(minField);
        if (stepMinMatch && hourField === '*' && domField === '*' && monthField === '*' && dowField === '*') {
            const mins = Number.parseInt(stepMinMatch[1], 10);
            if (mins > 0) {
                return formatIntervalHuman(mins * 60, intl);
            }
        }
        const stepHourMatch = (/^\*\/(\d+)$/).exec(hourField);
        if (minField === '0' && stepHourMatch && domField === '*' && monthField === '*' && dowField === '*') {
            const hrs = Number.parseInt(stepHourMatch[1], 10);
            if (hrs > 0) {
                return formatIntervalHuman(hrs * 3600, intl);
            }
        }
        const minNum = parseSingleInt(minField, 0, 59);
        const hourNum = parseSingleInt(hourField, 0, 23);
        const domNum = parseSingleInt(domField, 1, 31);
        if (minNum !== null && hourNum !== null && domNum !== null && monthField === '*' && dowField === '*') {
            return monthly(domNum, formatTimeHHMM(hourNum, minNum));
        }
    }

    return formatMessage({
        id: 'agent_harness.schedules.custom_cron',
        defaultMessage: 'Custom ({rawCron} UTC)',
        description: 'Advanced schedule with the unchanged expression and timezone',
    }, {rawCron});
}
