// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createIntl} from 'react-intl';

import {buildWorkLogEntries, type WorkLogDisplayEntry} from 'components/agent_harness/runtime_request_utils';

import {summarizeWorkLog} from './work_log_summary';

describe('components/agent_harness/agent_post/work_log_summary', () => {
    test('groups raw work-log entries into natural-language cowork summaries', () => {
        const entries: WorkLogDisplayEntry[] = [
            {id: 'r1', category: 'read', label: 'Read finance/Q1.xlsx', fileName: 'Q1.xlsx', status: 'completed'},
            {id: 'r2', category: 'read', label: 'Read finance/Q2.xlsx', fileName: 'Q2.xlsx', status: 'completed'},
            {id: 'r3', category: 'read', label: 'Read finance/Q3.xlsx', fileName: 'Q3.xlsx', status: 'completed'},
            {id: 'r4', category: 'read', label: 'Read finance/Q4.xlsx', fileName: 'Q4.xlsx', status: 'completed'},
            {id: 'w1', category: 'web', label: 'Searched web for "SaaS benchmarks"', status: 'completed'},
            {id: 'w2', category: 'web', label: 'Searched web for "Q3 ARR multiples"', status: 'completed'},
            {id: 'w3', category: 'web', label: 'Checked sec.gov', status: 'completed'},
            {id: 'e1', category: 'edit', label: 'Updated reports/Board_Deck.pptx', fileName: 'Board_Deck.pptx', status: 'completed'},
            {id: 'e2', category: 'edit', label: 'Updated reports/Summary.md', fileName: 'Summary.md', status: 'completed'},
        ];

        const result = summarizeWorkLog(entries, {isStreaming: false});
        expect(result.totalSteps).toBe(9);
        expect(result.liveThoughtLine).toBeNull();
        expect(result.groups.map((g) => g.summary)).toEqual([
            'Reviewed 4 files',
            'Searched the web (3 queries)',
            'Updated 2 documents',
        ]);
        expect(result.headline).toBe('Reviewed 4 files · Searched the web (3 queries) · Updated 2 documents');
    });

    test('uses file metadata and locale-specific plurals independently of the translated action label', () => {
        const {formatMessage} = createIntl({
            locale: 'ru',
            messages: {
                'agent_harness.log.read_path': 'Открыт документ {file}',
                'agent_harness.log.reviewed_file': 'Проверен файл {file}',
                'agent_harness.log.reviewed_count': '{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}',
                'agent_harness.log.reading_file': 'Чтение файла {file}…',
            },
        });
        const entries = buildWorkLogEntries([], [
            {id: '123', name: 'read', arguments: {file_path: '/tmp/work/План работы.docx'}, status: 5},
        ], formatMessage);
        expect(entries[0].label).toBe('Открыт документ work/План работы.docx');
        const result = summarizeWorkLog(entries, {formatMessage, isStreaming: true});
        expect(result.headline).toBe('Проверен файл План работы.docx');
        expect(result.liveThoughtLine).toBe('Чтение файла План работы.docx…');
        for (const [count, expected] of [[2, '2 файла'], [5, '5 файлов'], [21, '21 файл']] as const) {
            expect(summarizeWorkLog(Array(count).fill(entries[0]), {formatMessage}).headline).toBe(expected);
        }
    });

    test('keeps the search query out of a collapsed web summary', () => {
        const entries = buildWorkLogEntries([], [{id: '1', name: 'web_search', arguments: {query: 'internal name'}, status: 4}]);
        expect(entries[0].label).toContain('internal name');
        expect(summarizeWorkLog(entries).headline).toBe('Searched the web');
    });

    test('produces concise single-item summaries for each category', () => {
        expect(summarizeWorkLog([
            {id: '1', category: 'read', label: 'Read finance/Q3_Budget.xlsx', fileName: 'Q3_Budget.xlsx', status: 'completed'},
        ]).headline).toBe('Reviewed Q3_Budget.xlsx');

        expect(summarizeWorkLog([
            {id: '2', category: 'edit', label: 'Updated docs/Policy.docx', fileName: 'Policy.docx', status: 'completed'},
        ]).headline).toBe('Updated Policy.docx');

        expect(summarizeWorkLog([
            {id: '3', category: 'command', label: 'Ran pytest -q', status: 'completed'},
        ]).headline).toBe('Ran 1 workspace task');

        expect(summarizeWorkLog([
            {id: '4', category: 'search', label: 'Searched "budget"', status: 'completed'},
        ]).headline).toBe('Searched workspace');

        expect(summarizeWorkLog([
            {id: '5', category: 'web', label: 'Checked docs.example.com', webHost: 'docs.example.com', status: 'completed'},
        ]).headline).toBe('Checked docs.example.com');

        expect(summarizeWorkLog([
            {id: '6', category: 'tool', label: 'Create calendar event', status: 'completed'},
        ]).headline).toBe('Create calendar event');
    });

    test('builds a 1-sentence liveThoughtLine while streaming from running entry or reasoning', () => {
        const reading = summarizeWorkLog([
            {id: 'r1', category: 'read', label: 'Read finance/Q3_Budget.xlsx', fileName: 'Q3_Budget.xlsx', status: 'running'},
        ], {isStreaming: true});
        expect(reading.liveThoughtLine).toBe('Reading Q3_Budget.xlsx…');

        // Prefers currently running entry over earlier completed entries
        const mixed = summarizeWorkLog([
            {id: 'r1', category: 'read', label: 'Read finance/Q3_Budget.xlsx', fileName: 'Q3_Budget.xlsx', status: 'completed'},
            {id: 'e1', category: 'edit', label: 'Updated reports/Board_Summary.docx', fileName: 'Board_Summary.docx', status: 'running'},
        ], {isStreaming: true});
        expect(mixed.liveThoughtLine).toBe('Updating Board_Summary.docx…');

        // Falls back to reasoning text when no tool entries have arrived yet
        const reasoningOnly = summarizeWorkLog([], {
            isStreaming: true,
            reasoningText: '**Comparing regional sales numbers.** Next I will draft the memo.',
        });
        expect(reasoningOnly.liveThoughtLine).toBe('Comparing regional sales numbers…');

        // Returns null once streaming finishes
        const settled = summarizeWorkLog([
            {id: 'r1', category: 'read', label: 'Read finance/Q3_Budget.xlsx', fileName: 'Q3_Budget.xlsx', status: 'completed'},
        ], {isStreaming: false});
        expect(settled.liveThoughtLine).toBeNull();
    });

    test('tracks error and running flags per group', () => {
        const result = summarizeWorkLog([
            {id: 'c1', category: 'command', label: 'Ran npm test', status: 'failed', errorDetail: 'Exit code 1'},
            {id: 'c2', category: 'command', label: 'Ran npm run lint', status: 'running'},
        ], {isStreaming: true});

        expect(result.groups).toHaveLength(1);
        expect(result.groups[0].summary).toBe('Ran 2 workspace tasks');
        expect(result.groups[0].hasError).toBe(true);
        expect(result.groups[0].isRunning).toBe(true);
        expect(result.liveThoughtLine).toBe('Running a workspace task…');
    });
});
