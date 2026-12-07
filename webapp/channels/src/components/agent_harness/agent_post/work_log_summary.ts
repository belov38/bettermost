// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {WorkLogDisplayCategory, WorkLogDisplayEntry} from 'components/agent_harness/runtime_request_utils';

export type WorkLogSummaryGroup = {
    category: WorkLogDisplayCategory;
    count: number;
    summary: string;
    hasError: boolean;
    isRunning: boolean;
    entries: WorkLogDisplayEntry[];
};

export type WorkLogSummary = {
    headline: string;
    groups: WorkLogSummaryGroup[];
    liveThoughtLine: string | null;
    totalSteps: number;
};

export type SummarizeWorkLogOptions = {
    isStreaming?: boolean;
    reasoningText?: string;
};

function basenameFromTarget(raw: string): string {
    const trimmed = raw.trim().replace(/\s+\+\d+$/, '');
    if (!trimmed) {
        return '';
    }
    const parts = trimmed.split('/').filter(Boolean);
    return parts[parts.length - 1] || trimmed;
}

function extractEntryTarget(entry: WorkLogDisplayEntry): string {
    const label = entry.label.trim();
    if (!label) {
        return '';
    }
    const prefixes = [
        'Read ',
        'Updated ',
        'Edit ',
        'Edited ',
        'Checked ',
        'Browsed ',
        'Searched web for ',
        'Searched ',
        'Ran ',
    ];
    for (const prefix of prefixes) {
        if (label.startsWith(prefix)) {
            return label.slice(prefix.length).trim();
        }
    }
    return '';
}

function truncateLine(text: string, maxLen = 90): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) {
        return clean;
    }
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatGroupSummary(category: WorkLogDisplayCategory, entries: WorkLogDisplayEntry[]): string {
    const count = entries.length;
    const singleTarget = count === 1 ? extractEntryTarget(entries[0]) : '';
    const singleFile = singleTarget ? basenameFromTarget(singleTarget) : '';

    switch (category) {
    case 'read':
        if (count === 1) {
            if (singleFile && singleFile.toLowerCase() !== 'file') {
                return `Reviewed ${singleFile}`;
            }
            return 'Reviewed 1 file';
        }
        return `Reviewed ${count} files`;

    case 'edit':
        if (count === 1) {
            if (singleFile && singleFile.toLowerCase() !== 'files') {
                return `Updated ${singleFile}`;
            }
            return 'Updated 1 document';
        }
        return `Updated ${count} documents`;

    case 'web': {
        if (count === 1) {
            if (entries[0].label.startsWith('Checked ') && singleTarget && singleTarget.toLowerCase() !== 'web page') {
                return `Checked ${singleTarget}`;
            }
            return 'Searched the web';
        }
        return `Searched the web (${count} queries)`;
    }

    case 'search':
        if (count === 1) {
            return 'Searched workspace';
        }
        return `Searched workspace (${count} searches)`;

    case 'command':
        if (count === 1) {
            return 'Ran 1 workspace task';
        }
        return `Ran ${count} workspace tasks`;

    case 'tool':
    default:
        if (count === 1) {
            const label = entries[0].label.trim();
            return label || 'Completed 1 action';
        }
        return `Used ${count} tools`;
    }
}

function buildLiveThoughtFromEntry(entry: WorkLogDisplayEntry): string {
    const target = extractEntryTarget(entry);
    const file = target ? basenameFromTarget(target) : '';

    switch (entry.category) {
    case 'read':
        return file && file.toLowerCase() !== 'file' ? `Reading ${file}…` : 'Reading files…';
    case 'edit':
        return file && file.toLowerCase() !== 'files' ? `Updating ${file}…` : 'Updating documents…';
    case 'web':
        if (entry.label.startsWith('Checked ') && target && target.toLowerCase() !== 'web page') {
            return `Checking ${target}…`;
        }
        if (entry.label.startsWith('Searched web for ') && target) {
            return `Searching the web for ${target}…`;
        }
        return 'Searching the web…';
    case 'search':
        if (entry.label.startsWith('Searched ') && target && target.toLowerCase() !== 'workspace') {
            return `Searching workspace for ${target}…`;
        }
        return 'Searching workspace…';
    case 'command':
        return 'Running a workspace task…';
    case 'tool':
    default: {
        const clean = entry.label.trim().replace(/[.…]+$/, '');
        return clean ? `${truncateLine(clean, 72)}…` : 'Working on your request…';
    }
    }
}

function buildLiveThoughtFromReasoning(reasoningText: string | undefined): string | null {
    if (!reasoningText) {
        return null;
    }
    const lines = reasoningText.
        split(/\r?\n/).
        map((line) => line.replace(/^[\s#*>-]+/, '').replace(/\*\*/g, '').trim()).
        filter(Boolean);
    if (lines.length === 0) {
        return null;
    }
    const latestLine = lines[lines.length - 1];
    const firstSentenceMatch = latestLine.match(/^[^.!?]+[.!?]?/);
    const sentence = (firstSentenceMatch ? firstSentenceMatch[0] : latestLine).trim().replace(/[.…]+$/, '');
    if (!sentence) {
        return null;
    }
    return `${truncateLine(sentence, 84)}…`;
}

export function summarizeWorkLog(
    entries: WorkLogDisplayEntry[],
    options: SummarizeWorkLogOptions = {},
): WorkLogSummary {
    const {isStreaming = false, reasoningText} = options;
    const groupsByCategory = new Map<WorkLogDisplayCategory, WorkLogDisplayEntry[]>();

    for (const entry of entries) {
        const list = groupsByCategory.get(entry.category);
        if (list) {
            list.push(entry);
        } else {
            groupsByCategory.set(entry.category, [entry]);
        }
    }

    const groups: WorkLogSummaryGroup[] = [];
    for (const [category, catEntries] of groupsByCategory.entries()) {
        groups.push({
            category,
            count: catEntries.length,
            summary: formatGroupSummary(category, catEntries),
            hasError: catEntries.some((e) => e.status === 'failed' || e.status === 'rejected' || e.status === 'declined'),
            isRunning: catEntries.some((e) => e.status === 'running' || e.status === 'pending'),
            entries: catEntries,
        });
    }

    let headline = '';
    if (groups.length === 1) {
        headline = groups[0].summary;
    } else if (groups.length > 1) {
        const primary = groups.slice(0, 3).map((g) => g.summary).join(' · ');
        const remaining = groups.length - 3;
        headline = remaining > 0 ? `${primary} · +${remaining} more` : primary;
    }

    let liveThoughtLine: string | null = null;
    if (isStreaming) {
        let activeEntry: WorkLogDisplayEntry | undefined;
        for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].status === 'running' || entries[i].status === 'pending') {
                activeEntry = entries[i];
                break;
            }
        }
        if (!activeEntry && entries.length > 0) {
            activeEntry = entries[entries.length - 1];
        }
        if (activeEntry) {
            liveThoughtLine = buildLiveThoughtFromEntry(activeEntry);
        } else {
            liveThoughtLine = buildLiveThoughtFromReasoning(reasoningText);
        }
    }

    return {
        headline,
        groups,
        liveThoughtLine,
        totalSteps: entries.length,
    };
}
