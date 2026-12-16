// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createIntl} from 'react-intl';

import {
    createDefaultPreset,
    nextScheduleTime,
    formatScheduleHuman,
    INTERVAL_PRESET_OPTIONS,
    parseTimeHHMM,
    presetToScheduleTiming,
    scheduleTimingToPreset,
    validateCronExpression,
} from './schedule_presets';

describe('components/agent_harness/automations/schedule_presets', () => {
    test('previews the next UTC run across midnight and weekends without modifying the schedule', () => {
        const at = new Date('2026-12-18T12:00:00Z');
        const preset = {...createDefaultPreset(), hour: 10, minute: 30};
        expect(nextScheduleTime({...preset, kind: 'daily'}, at)?.toISOString()).toBe('2026-12-19T10:30:00.000Z');
        expect(nextScheduleTime({...preset, kind: 'weekdays'}, at)?.toISOString()).toBe('2026-12-21T10:30:00.000Z');
        expect(nextScheduleTime({...preset, kind: 'weekly', weekday: 5}, at)?.toISOString()).toBe('2026-12-25T10:30:00.000Z');
        expect(nextScheduleTime({...preset, kind: 'custom'}, at)).toBeUndefined();
        expect(nextScheduleTime({...preset, kind: 'interval'}, at)).toBeUndefined();
        expect(at.toISOString()).toBe('2026-12-18T12:00:00.000Z');
    });

    test('shows localized weekly times and intervals without changing the cron expression', () => {
        const intl = createIntl({locale: 'ru',
            messages: {
                'agent_harness.schedules.every_week': '{weekday} в {time} UTC',
                'agent_harness.schedules.every_hour': '{count} ч',
            }});
        expect(formatScheduleHuman({cron_expr: '30 11 * * 5'}, intl)).toMatch(/пятница в 11:30 UTC/i);
        expect(formatScheduleHuman({interval_seconds: 7200}, intl)).toBe('2 ч');
    });

    describe('presetToScheduleTiming & scheduleTimingToPreset roundtrip', () => {
        test('daily preset converts cleanly to cron and back', () => {
            const preset = {
                ...createDefaultPreset(),
                kind: 'daily' as const,
                hour: 8,
                minute: 30,
            };
            const timing = presetToScheduleTiming(preset);
            expect(timing).toEqual({cron_expr: '30 8 * * *', interval_seconds: 0});

            const parsed = scheduleTimingToPreset(timing);
            expect(parsed.kind).toBe('daily');
            expect(parsed.hour).toBe(8);
            expect(parsed.minute).toBe(30);
        });

        test('weekdays preset converts cleanly to 1-5 cron and back', () => {
            const preset = {
                ...createDefaultPreset(),
                kind: 'weekdays' as const,
                hour: 9,
                minute: 0,
            };
            const timing = presetToScheduleTiming(preset);
            expect(timing).toEqual({cron_expr: '0 9 * * 1-5', interval_seconds: 0});

            const parsed = scheduleTimingToPreset(timing);
            expect(parsed.kind).toBe('weekdays');
            expect(parsed.hour).toBe(9);
            expect(parsed.minute).toBe(0);

            const namedParsed = scheduleTimingToPreset({cron_expr: '15 14 * * MON-FRI'});
            expect(namedParsed.kind).toBe('weekdays');
            expect(namedParsed.hour).toBe(14);
            expect(namedParsed.minute).toBe(15);
        });

        test('weekly preset converts cleanly for all days including Sunday 0 and 7', () => {
            const preset = {
                ...createDefaultPreset(),
                kind: 'weekly' as const,
                weekday: 1 as const,
                hour: 10,
                minute: 30,
            };
            const timing = presetToScheduleTiming(preset);
            expect(timing).toEqual({cron_expr: '30 10 * * 1', interval_seconds: 0});

            const parsed = scheduleTimingToPreset(timing);
            expect(parsed.kind).toBe('weekly');
            expect(parsed.weekday).toBe(1);
            expect(parsed.hour).toBe(10);
            expect(parsed.minute).toBe(30);

            const sundaySeven = scheduleTimingToPreset({cron_expr: '0 11 * * 7'});
            expect(sundaySeven.kind).toBe('weekly');
            expect(sundaySeven.weekday).toBe(0);

            const fridayNamed = scheduleTimingToPreset({cron_expr: '0 16 * * FRI'});
            expect(fridayNamed.kind).toBe('weekly');
            expect(fridayNamed.weekday).toBe(5);
        });

        test('interval preset converts cleanly for 1h, 2h, 4h, 6h, 12h options', () => {
            for (const opt of INTERVAL_PRESET_OPTIONS) {
                const timing = presetToScheduleTiming({
                    ...createDefaultPreset(),
                    kind: 'interval',
                    intervalSeconds: opt.seconds,
                });
                expect(timing).toEqual({cron_expr: '', interval_seconds: opt.seconds});

                const parsed = scheduleTimingToPreset(timing);
                expect(parsed.kind).toBe('interval');
                expect(parsed.intervalSeconds).toBe(opt.seconds);
            }
        });

        test('custom cron expressions roundtrip as custom preset', () => {
            const timing = presetToScheduleTiming({
                ...createDefaultPreset(),
                kind: 'custom',
                customCron: '  15 9 1 * *  ',
            });
            expect(timing).toEqual({cron_expr: '15 9 1 * *', interval_seconds: 0});

            const parsed = scheduleTimingToPreset(timing);
            expect(parsed.kind).toBe('custom');
            expect(parsed.customCron).toBe('15 9 1 * *');
        });

        test('recognizes shorthand descriptors (@daily, @weekly, @hourly, @every)', () => {
            expect(scheduleTimingToPreset({cron_expr: '@daily'})).toMatchObject({kind: 'daily', hour: 0, minute: 0});
            expect(scheduleTimingToPreset({cron_expr: '@weekly'})).toMatchObject({kind: 'weekly', weekday: 0, hour: 0, minute: 0});
            expect(scheduleTimingToPreset({cron_expr: '@hourly'})).toMatchObject({kind: 'custom', customCron: '@hourly'});
            expect(scheduleTimingToPreset({cron_expr: '@every 4h'})).toMatchObject({kind: 'interval', intervalSeconds: 14400});
        });

        test('preserves top-of-hour cron 0 * * * * as custom cron without converting to rolling interval', () => {
            const parsed = scheduleTimingToPreset({cron_expr: '0 * * * *', interval_seconds: 0});
            expect(parsed.kind).toBe('custom');
            expect(parsed.customCron).toBe('0 * * * *');

            const timing = presetToScheduleTiming(parsed);
            expect(timing).toEqual({cron_expr: '0 * * * *', interval_seconds: 0});
            expect(formatScheduleHuman({cron_expr: '0 * * * *'})).toBe('Every hour');
            expect(formatScheduleHuman({cron_expr: '@hourly'})).toBe('Every hour');
        });
    });

    describe('validateCronExpression', () => {
        test('accepts valid 5-field cron expressions and shorthands', () => {
            const validExprs = [
                '0 9 * * 1-5',
                '30 8 * * *',
                '0 9 * * 1',
                '*/5 * * * *',
                '*/15 8-18 * * MON-FRI',
                '0 10 * * SAT-SUN',
                '0 9 1 * *',
                '@hourly',
                '@daily',
                '@weekly',
                '@monthly',
                '@every 30m',
            ];
            for (const expr of validExprs) {
                expect(validateCronExpression(expr)).toEqual({valid: true});
            }
        });

        test('rejects expressions violating the 5-minute guardrail', () => {
            for (const expr of ['* * * * *', '*/2 * * * *', '*/4 * * * *', '0,2 * * * *', '1,58 * * * *', '@every 4m', '@every 30s']) {
                const res = validateCronExpression(expr);
                expect(res.valid).toBe(false);
                expect(res.error).toMatch(/5 minutes/i);
                expect(res.code).toBe('min_interval');
            }
        });

        test('rejects malformed expressions and impossible calendar dates', () => {
            for (const expr of ['', '0 9 * *', '60 9 * * *', '0 25 * * *', '0 0 31 2 *', '0 9 * * 9', '@yearly_invalid', '@every bogus']) {
                const res = validateCronExpression(expr);
                expect(res.valid).toBe(false);
                expect(res.error).toBeTruthy();
            }
        });
    });

    describe('formatScheduleHuman', () => {
        test('formats standard schedules into friendly phrases', () => {
            expect(formatScheduleHuman({cron_expr: '0 9 * * 1-5'})).toBe('Weekdays at 09:00 UTC');
            expect(formatScheduleHuman({cron_expr: '30 10 * * 1'})).toBe('Every Monday at 10:30 UTC');
            expect(formatScheduleHuman({cron_expr: '30 8 * * *'})).toBe('Every day at 08:30 UTC');
            expect(formatScheduleHuman({interval_seconds: 14400})).toBe('Every 4 hours');
            expect(formatScheduleHuman({interval_seconds: 3600})).toBe('Every hour');
            expect(formatScheduleHuman({interval_seconds: 900})).toBe('Every 15 minutes');
            expect(formatScheduleHuman({cron_expr: '0 9 1 * *'})).toBe('Monthly on day 1 at 09:00 UTC');
            expect(formatScheduleHuman({cron_expr: '*/15 * * * *'})).toBe('Every 15 minutes');
            expect(formatScheduleHuman({cron_expr: '15 9-17/2 * * 1-5'})).toBe('Custom (15 9-17/2 * * 1-5 UTC)');
        });
    });

    describe('parseTimeHHMM', () => {
        test('parses valid HH:MM and rejects invalid inputs', () => {
            expect(parseTimeHHMM('09:30')).toEqual({hour: 9, minute: 30});
            expect(parseTimeHHMM('23:59')).toEqual({hour: 23, minute: 59});
            expect(parseTimeHHMM('24:00')).toBeNull();
            expect(parseTimeHHMM('12:60')).toBeNull();
            expect(parseTimeHHMM('bad')).toBeNull();
        });
    });
});
