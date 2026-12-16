// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {messages} from './messages';

import type {AgentSchedule} from '@agents/types';
import type {IntlShape} from 'react-intl';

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

export const INTERVAL_PRESET_OPTIONS = [900, 1800, 3600, 7200, 14400, 21600, 43200];

export function weekdayName(intl: IntlShape, weekday: number, format: 'short' | 'long' = 'long') {
    // Use a fixed Sunday in UTC so the labels always match cron weekday numbers.
    return intl.formatDate(Date.UTC(2025, 0, 5 + weekday), {weekday: format, timeZone: 'UTC'});
}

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
        intervalSeconds: 3600,
        customCron: '0 9 * * 1-5',
    };
}

export function pad2(n: number): string {
    return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

export function formatTimeHHMM(hour: number, minute: number): string {
    return `${pad2(hour)}:${pad2(minute)}`;
}

export function parseTimeHHMM(value: string): {hour: number; minute: number} | null {
    const match = (/^(\d{1,2}):(\d{2})$/).exec(value.trim());
    if (!match) {
        return null;
    }
    const hour = Number.parseInt(match[1], 10);
    const minute = Number.parseInt(match[2], 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return null;
    }
    return {hour, minute};
}

function parseSingleInt(raw: string, min: number, max: number): number | null {
    if (!(/^\d+$/).test(raw.trim())) {
        return null;
    }
    const v = Number.parseInt(raw.trim(), 10);
    return v >= min && v <= max ? v : null;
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

export function formatIntervalHuman(seconds: number, intl: IntlShape): string {
    if (!seconds || seconds <= 0) {
        return intl.formatMessage(messages.unscheduled);
    }
    if (seconds % 86400 === 0) {
        return intl.formatMessage(messages.days, {n: seconds / 86400});
    }
    if (seconds % 3600 === 0) {
        return intl.formatMessage(messages.hours, {n: seconds / 3600});
    }
    if (seconds % 60 === 0) {
        return intl.formatMessage(messages.minutes, {n: seconds / 60});
    }
    return intl.formatMessage(messages.seconds, {n: seconds});
}

// The scheduler interprets wall-clock times in UTC. Display the actual next local
// date as well, including the date change at midnight and daylight saving shifts.
export function nextPresetTime(preset: SchedulePresetValue, now = Date.now()): number | undefined {
    if (preset.kind !== 'daily' && preset.kind !== 'weekdays' && preset.kind !== 'weekly') {
        return undefined;
    }
    const date = new Date(now);
    date.setUTCHours(preset.hour, preset.minute, 0, 0);
    for (let day = 0; day <= 7; day++) {
        const weekday = date.getUTCDay();
        const matches = preset.kind === 'daily' ||
            (preset.kind === 'weekdays' && weekday >= 1 && weekday <= 5) ||
            (preset.kind === 'weekly' && weekday === preset.weekday);
        if (matches && date.getTime() > now) {
            return date.getTime();
        }
        date.setUTCDate(date.getUTCDate() + 1);
    }
    return undefined;
}

export function presetToScheduleTiming(preset: SchedulePresetValue): {cron_expr: string; interval_seconds: number} {
    switch (preset.kind) {
        case 'daily':
            return {cron_expr: `${preset.minute} ${preset.hour} * * *`, interval_seconds: 0};
        case 'weekdays':
            return {cron_expr: `${preset.minute} ${preset.hour} * * 1-5`, interval_seconds: 0};
        case 'weekly':
            return {cron_expr: `${preset.minute} ${preset.hour} * * ${preset.weekday}`, interval_seconds: 0};
        case 'interval':
            return {cron_expr: '', interval_seconds: Math.max(300, preset.intervalSeconds || 3600)};
        case 'custom':
        default:
            return {cron_expr: preset.customCron.trim(), interval_seconds: 0};
    }
}

export function scheduleTimingToPreset(timing: ScheduleTimingInput): SchedulePresetValue {
    const defaults = createDefaultPreset();
    const intervalSeconds = timing.interval_seconds ?? 0;
    const rawCron = (timing.cron_expr ?? '').trim();

    if (intervalSeconds > 0 && !rawCron) {
        return {...defaults, kind: 'interval', intervalSeconds};
    }

    const lower = rawCron.toLowerCase();
    if (lower === '@daily' || lower === '@midnight') {
        return {...defaults, kind: 'daily', hour: 0, minute: 0, customCron: '0 0 * * *'};
    }
    if (lower === '@weekly') {
        return {...defaults, kind: 'weekly', hour: 0, minute: 0, weekday: 0, customCron: '0 0 * * 0'};
    }

    const fields = rawCron.split(/\s+/);
    if (fields.length === 5) {
        const [minField, hourField, domField, monthField, dowField] = fields;
        const minute = parseSingleInt(minField, 0, 59);
        const hour = parseSingleInt(hourField, 0, 23);
        if (minute !== null && hour !== null && domField === '*' && monthField === '*') {
            if (dowField === '*') {
                return {...defaults, kind: 'daily', hour, minute, customCron: rawCron};
            }
            const normDow = dowField.trim().toUpperCase();
            if (normDow === '1-5' || normDow === 'MON-FRI') {
                return {...defaults, kind: 'weekdays', hour, minute, customCron: rawCron};
            }
            const singleDay = parseSingleWeekday(dowField);
            if (singleDay !== null) {
                return {...defaults, kind: 'weekly', hour, minute, weekday: singleDay, customCron: rawCron};
            }
        }
    }

    return {...defaults, kind: 'custom', customCron: rawCron || defaults.customCron};
}

const SUPPORTED_CRON_MACROS = new Set(['@hourly', '@daily', '@midnight', '@weekly', '@monthly']);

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

// Go time.Duration is signed int64 nanoseconds: max = (1 << 63) - 1 = 9223372036854775807ns
const MAX_GO_DURATION_NS = BigInt('9223372036854775807');
const MIN_INTERVAL_NS = BigInt('300000000000');

const DURATION_UNIT_NS: Record<string, bigint> = {
    ns: BigInt(1),
    us: BigInt(1000),
    µs: BigInt(1000),
    ms: BigInt(1000000),
    s: BigInt(1000000000),
    m: BigInt('60000000000'),
    h: BigInt('3600000000000'),
};

function parseEveryDurationNs(expr: string): bigint | null {
    const match = (/^@every\s+(.+)$/i).exec(expr.trim());
    if (!match) {
        return null;
    }
    let raw = match[1].trim();
    if (raw.startsWith('+')) {
        raw = raw.slice(1);
    }
    if (!raw || !(/^(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ms|us|µs|ns|h|m|s))+$/).test(raw)) {
        return null;
    }
    let totalNs = BigInt(0);
    const tokenRe = /(\d*(?:\.\d*)?)(ms|us|µs|ns|h|m|s)/g;
    let tok = tokenRe.exec(raw);
    while (tok !== null) {
        const numStr = tok[1];
        const unit = tok[2];
        const unitNs = DURATION_UNIT_NS[unit];
        if (!numStr || numStr === '.' || !unitNs) {
            return null;
        }
        const [intPart = '', fracPart = ''] = numStr.split('.');
        const whole = intPart ? BigInt(intPart) : BigInt(0);
        if (whole > MAX_GO_DURATION_NS / unitNs) {
            return null;
        }
        const wholeNs = whole * unitNs;

        let fracNs = BigInt(0);
        const trimmedFrac = fracPart.replace(/0+$/, '');
        if (trimmedFrac.length > 0) {
            let denom = BigInt(1);
            for (let i = 0; i < trimmedFrac.length; i++) {
                denom *= BigInt(10);
            }
            fracNs = (BigInt(trimmedFrac) * unitNs) / denom;
        }

        const partNs = wholeNs + fracNs;
        if (partNs > MAX_GO_DURATION_NS - totalNs) {
            return null;
        }
        totalNs += partNs;
        tok = tokenRe.exec(raw);
    }
    return totalNs > BigInt(0) ? totalNs : null;
}

function parseCronToken(
    raw: string,
    min: number,
    max: number,
    names?: Record<string, number>,
): number | null {
    const upper = raw.trim().toUpperCase();
    if (names && upper in names) {
        return names[upper];
    }
    return parseSingleInt(upper, min, max);
}

type ExpandedCronField = {
    values: Set<number>;
    isWild: boolean;
};

function expandCronField(
    field: string,
    min: number,
    max: number,
    names?: Record<string, number>,
    wrapSevenToZero = false,
): ExpandedCronField | null {
    const trimmedField = field.trim();
    if (!trimmedField) {
        return null;
    }
    const isWild = trimmedField === '*';
    const values = new Set<number>();
    const parts = trimmedField.split(',');
    for (const rawPart of parts) {
        const part = rawPart.trim();
        if (!part) {
            return null;
        }
        const [rangePart, stepPart, ...extra] = part.split('/');
        if (extra.length > 0) {
            return null;
        }
        let step = 1;
        if (stepPart !== undefined) {
            const parsedStep = parseSingleInt(stepPart, 1, Number.MAX_SAFE_INTEGER);
            if (parsedStep === null) {
                return null;
            }
            step = parsedStep;
        }

        let start = min;
        let end = max;
        if (rangePart === '*') {
            start = min;
            end = wrapSevenToZero && max === 7 ? 6 : max;
        } else if (rangePart.includes('-')) {
            const [sStr, eStr, ...extraRange] = rangePart.split('-');
            if (extraRange.length > 0) {
                return null;
            }
            const s = parseCronToken(sStr, min, max, names);
            let e = parseCronToken(eStr, min, max, names);
            if (s === null || e === null) {
                return null;
            }

            // Support weekday ranges ending on Sunday such as FRI-SUN or SAT-SUN (where SUN parses as 0).
            if (wrapSevenToZero && e === 0 && s > 0) {
                e = 7;
            }
            if (s > e) {
                return null;
            }
            start = s;
            end = e;
        } else {
            const single = parseCronToken(rangePart, min, max, names);
            if (single === null) {
                return null;
            }
            start = single;
            if (stepPart === undefined) {
                end = single;
            } else {
                end = wrapSevenToZero && max === 7 ? 6 : max;
            }
        }

        for (let v = start; v <= end; v += step) {
            values.add(wrapSevenToZero && v === 7 ? 0 : v);
        }
    }
    if (values.size === 0) {
        return null;
    }
    return {values, isWild};
}

type CronSpec = {
    minutes: Set<number>;
    hours: Set<number>;
    dom: Set<number>;
    months: Set<number>;
    dow: Set<number>;
    domWild: boolean;
    dowWild: boolean;
};

function cronDayMatches(spec: CronSpec, d: Date): boolean {
    const domMatch = spec.dom.has(d.getUTCDate());
    const dowMatch = spec.dow.has(d.getUTCDay());
    if (spec.domWild && spec.dowWild) {
        return true;
    }
    if (spec.domWild) {
        return dowMatch;
    }
    if (spec.dowWild) {
        return domMatch;
    }
    return domMatch || dowMatch;
}

function nextCronFireTime(spec: CronSpec, baseMs: number): number | null {
    const d = new Date(baseMs);
    d.setUTCSeconds(0, 0);
    d.setUTCMinutes(d.getUTCMinutes() + 1);
    const limitYear = d.getUTCFullYear() + 5;

    while (d.getUTCFullYear() <= limitYear) {
        if (!spec.months.has(d.getUTCMonth() + 1)) {
            d.setUTCMonth(d.getUTCMonth() + 1, 1);
            d.setUTCHours(0, 0, 0, 0);
            continue;
        }
        if (!cronDayMatches(spec, d)) {
            d.setUTCDate(d.getUTCDate() + 1);
            d.setUTCHours(0, 0, 0, 0);
            continue;
        }
        if (!spec.hours.has(d.getUTCHours())) {
            d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0);
            continue;
        }
        if (!spec.minutes.has(d.getUTCMinutes())) {
            d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0);
            continue;
        }
        return d.getTime();
    }
    return null;
}

const MIN_INTERVAL_MS = 5 * 60 * 1000;
const CRON_GUARDRAIL_SAMPLE_STEPS = 24;

export function validateCronExpression(raw: string): {valid: boolean; error?: string} {
    const trimmed = raw.trim();
    if (!trimmed) {
        return {valid: false, error: 'Enter a 5-field cron expression.'};
    }
    const lower = trimmed.toLowerCase();
    if (SUPPORTED_CRON_MACROS.has(lower)) {
        return {valid: true};
    }
    if (lower.startsWith('@every')) {
        const durationNs = parseEveryDurationNs(trimmed);
        if (durationNs === null) {
            return {valid: false, error: 'Invalid @every duration (e.g. @every 15m or @every 1.5h).'};
        }
        if (durationNs < MIN_INTERVAL_NS) {
            return {valid: false, error: 'Schedules must run at most once every 5 minutes.'};
        }
        return {valid: true};
    }

    const fields = trimmed.split(/\s+/);
    if (fields.length !== 5) {
        return {valid: false, error: 'Use 5 fields: minute hour day month weekday (e.g. 0 9 * * 1-5), or @hourly / @daily / @weekly / @monthly / @every 15m.'};
    }
    const [minField, hourField, domField, monthField, dowField] = fields;
    const minParsed = expandCronField(minField, 0, 59);
    if (!minParsed) {
        return {valid: false, error: 'Invalid minute field in cron expression.'};
    }
    const hourParsed = expandCronField(hourField, 0, 23);
    if (!hourParsed) {
        return {valid: false, error: 'Invalid hour field in cron expression.'};
    }
    const domParsed = expandCronField(domField, 1, 31);
    if (!domParsed) {
        return {valid: false, error: 'Invalid day-of-month field in cron expression.'};
    }
    const monthParsed = expandCronField(monthField, 1, 12, CRON_MONTH_NAMES);
    if (!monthParsed) {
        return {valid: false, error: 'Invalid month field in cron expression.'};
    }
    const dowParsed = expandCronField(dowField, 0, 7, CRON_DOW_NAMES, true);
    if (!dowParsed) {
        return {valid: false, error: 'Invalid day-of-week field in cron expression.'};
    }

    const spec: CronSpec = {
        minutes: minParsed.values,
        hours: hourParsed.values,
        dom: domParsed.values,
        months: monthParsed.values,
        dow: dowParsed.values,
        domWild: domParsed.isWild,
        dowWild: dowParsed.isWild,
    };

    const anchorMs = Date.UTC(2025, 0, 1, 0, 0, 0, 0);
    let prev = nextCronFireTime(spec, anchorMs);
    if (prev === null) {
        return {valid: false, error: 'Cron expression does not match any valid date.'};
    }
    for (let i = 0; i < CRON_GUARDRAIL_SAMPLE_STEPS; i++) {
        const next = nextCronFireTime(spec, prev);
        if (next === null) {
            break;
        }
        if (next - prev < MIN_INTERVAL_MS) {
            return {valid: false, error: 'Schedules must run at most once every 5 minutes.'};
        }
        prev = next;
    }
    return {valid: true};
}

export function formatScheduleHuman(schedule: Pick<AgentSchedule, 'cron_expr' | 'interval_seconds'>, intl: IntlShape): string {
    const rawCron = (schedule.cron_expr ?? '').trim();
    const intervalSeconds = schedule.interval_seconds ?? 0;

    if (intervalSeconds > 0 && !rawCron) {
        return formatIntervalHuman(intervalSeconds, intl);
    }
    const lower = rawCron.toLowerCase();
    if (lower === '@hourly') {
        return formatIntervalHuman(3600, intl);
    }
    if (lower === '@monthly') {
        return intl.formatMessage(messages.at_monthly);
    }
    if (lower.startsWith('@every')) {
        const everyNs = parseEveryDurationNs(rawCron);
        if (everyNs !== null) {
            const everySecs = Number(everyNs / BigInt(1000000000));
            if (everySecs > 0 && Number.isSafeInteger(everySecs)) {
                return formatIntervalHuman(everySecs, intl);
            }
        }
    }

    const preset = scheduleTimingToPreset(schedule);
    if (preset.kind === 'interval') {
        return formatIntervalHuman(preset.intervalSeconds, intl);
    }
    const time = formatTimeHHMM(preset.hour, preset.minute);
    if (preset.kind === 'daily') {
        return intl.formatMessage(messages.at_daily, {time});
    }
    if (preset.kind === 'weekdays') {
        return intl.formatMessage(messages.at_weekdays, {time});
    }
    if (preset.kind === 'weekly') {
        return intl.formatMessage(messages.at_weekly, {time, day: weekdayName(intl, preset.weekday)});
    }

    const fields = rawCron.split(/\s+/);
    if (fields.length === 5) {
        const [minField, hourField, domField, monthField, dowField] = fields;
        if (minField === '0' && hourField === '*' && domField === '*' && monthField === '*' && dowField === '*') {
            return formatIntervalHuman(3600, intl);
        }
        const stepMinMatch = (/^\*\/(\d+)$/).exec(minField);
        if (stepMinMatch && hourField === '*' && domField === '*' && monthField === '*' && dowField === '*') {
            const mins = Number.parseInt(stepMinMatch[1], 10);
            if (mins >= 60) {
                return formatIntervalHuman(3600, intl);
            }
            if (mins > 0 && 60 % mins === 0) {
                return formatIntervalHuman(mins * 60, intl);
            }
        }
        const stepHourMatch = (/^\*\/(\d+)$/).exec(hourField);
        if (minField === '0' && stepHourMatch && domField === '*' && monthField === '*' && dowField === '*') {
            const hrs = Number.parseInt(stepHourMatch[1], 10);
            if (hrs >= 24) {
                return intl.formatMessage(messages.at_daily, {time: '00:00'});
            }
            if (hrs > 0 && 24 % hrs === 0) {
                return formatIntervalHuman(hrs * 3600, intl);
            }
        }
    }

    return rawCron ? intl.formatMessage(messages.at_custom, {cron: rawCron}) : intl.formatMessage(messages.unscheduled);
}

export function formatScheduleTimestamp(
    ms: number | undefined,
    options?: {locale?: string; timeZone?: string},
): string {
    if (!ms || ms <= 0) {
        return '—';
    }
    const locale = options?.locale || undefined;
    try {
        return new Intl.DateTimeFormat(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZone: options?.timeZone || undefined,
            timeZoneName: 'shortOffset',
        }).format(new Date(ms));
    } catch {
        try {
            return new Intl.DateTimeFormat(locale, {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                timeZone: options?.timeZone || undefined,
                timeZoneName: 'short',
            }).format(new Date(ms));
        } catch {
            return String(ms);
        }
    }
}
