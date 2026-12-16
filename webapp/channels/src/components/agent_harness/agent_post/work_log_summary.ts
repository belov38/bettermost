// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {IntlShape} from 'react-intl';

import type {WorkLogDisplayCategory, WorkLogDisplayEntry} from 'components/agent_harness/runtime_request_utils';

import {getIntl} from 'utils/i18n';

type FormatMessage = IntlShape['formatMessage'];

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
    formatMessage?: FormatMessage;
    isStreaming?: boolean;
    reasoningText?: string;
};

function truncateLine(text: string, maxLen = 90): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) {
        return clean;
    }
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatGroupSummary(category: WorkLogDisplayCategory, entries: WorkLogDisplayEntry[], formatMessage: FormatMessage): string {
    const count = entries.length;
    const single = count === 1 ? entries[0] : undefined;
    switch (category) {
    case 'read':
        if (single?.fileName) {
            return formatMessage({id: 'agent_harness.log.reviewed_file', defaultMessage: 'Reviewed {file}', description: 'Activity summary for one named file'}, {file: single.fileName});
        }
        return formatMessage({id: 'agent_harness.log.reviewed_count', defaultMessage: 'Reviewed {count, plural, one {# file} other {# files}}', description: 'Files reviewed in an agent task'}, {count});
    case 'edit':
        if (single?.fileName) {
            return formatMessage({id: 'agent_harness.log.updated_file', defaultMessage: 'Updated {file}', description: 'Completed action in an agent activity log'}, {file: single.fileName});
        }
        return formatMessage({id: 'agent_harness.log.edited_count', defaultMessage: 'Updated {count, plural, one {# document} other {# documents}}', description: 'Documents updated in an agent task'}, {count});
    case 'web':
        if (single) {
            return single.webHost ? formatMessage({id: 'agent_harness.log.checked_host', defaultMessage: 'Checked {host}', description: 'Completed action in an agent activity log'}, {host: single.webHost}) :
                formatMessage({id: 'agent_harness.log.searched_web', defaultMessage: 'Searched the web', description: 'Completed action in an agent activity log'});
        }
        return formatMessage({id: 'agent_harness.log.web_count', defaultMessage: 'Searched the web ({count, plural, one {# query} other {# queries}})', description: 'Web searches in an agent task'}, {count});
    case 'search':
        if (single) {
            return formatMessage({id: 'agent_harness.log.searched_workspace', defaultMessage: 'Searched workspace', description: 'Completed action in an agent activity log'});
        }
        return formatMessage({id: 'agent_harness.log.search_count', defaultMessage: 'Searched workspace ({count, plural, one {# search} other {# searches}})', description: 'Searches inside the agent workspace'}, {count});
    case 'command':
        return formatMessage({id: 'agent_harness.log.task_count', defaultMessage: 'Ran {count, plural, one {# workspace task} other {# workspace tasks}}', description: 'Commands run by an agent in the workspace'}, {count});
    default:
        if (single) {
            return single.label.trim() || formatMessage({id: 'agent_harness.log.completed_action', defaultMessage: 'Completed 1 action', description: 'One agent action without a name'});
        }
        return formatMessage({id: 'agent_harness.log.tool_count', defaultMessage: 'Used {count, plural, one {# tool} other {# tools}}', description: 'Tools used in an agent task'}, {count});
    }
}

// Use the structured file, host and query. A translated label has no stable prefix.
function buildLiveThoughtFromEntry(entry: WorkLogDisplayEntry, formatMessage: FormatMessage): string {
    const {fileName, webHost, query} = entry;
    switch (entry.category) {
    case 'read':
        return fileName ? formatMessage({id: 'agent_harness.log.reading_file', defaultMessage: 'Reading {file}…', description: 'An agent is reading a named file'}, {file: fileName}) :
            formatMessage({id: 'agent_harness.log.reading_files', defaultMessage: 'Reading files…', description: 'An agent is reading files'});
    case 'edit':
        return fileName ? formatMessage({id: 'agent_harness.log.updating_file', defaultMessage: 'Updating {file}…', description: 'An agent is changing a named file'}, {file: fileName}) :
            formatMessage({id: 'agent_harness.log.updating_documents', defaultMessage: 'Updating documents…', description: 'An agent is editing documents'});
    case 'web':
        if (webHost) {
            return formatMessage({id: 'agent_harness.log.checking_host', defaultMessage: 'Checking {host}…', description: 'An agent is consulting a website'}, {host: webHost});
        }
        if (query) {
            return formatMessage({id: 'agent_harness.log.searching_web_query', defaultMessage: 'Searching the web for "{query}"…', description: 'Live web search with its original query'}, {query});
        }
        return formatMessage({id: 'agent_harness.log.searching_web', defaultMessage: 'Searching the web…', description: 'An agent is searching the web'});
    case 'search':
        if (query) {
            return formatMessage({id: 'agent_harness.log.searching_workspace_query', defaultMessage: 'Searching workspace for "{query}"…', description: 'Live workspace search with its original query'}, {query});
        }
        return formatMessage({id: 'agent_harness.log.searching_workspace', defaultMessage: 'Searching workspace…', description: 'An agent is searching the workspace'});
    case 'command':
        return formatMessage({id: 'agent_harness.log.running_task', defaultMessage: 'Running a workspace task…', description: 'An agent is running a command in the workspace'});
    default: {
        const clean = entry.label.trim().replace(/[.…]+$/, '');
        return clean ? `${truncateLine(clean, 72)}…` : formatMessage({id: 'agent_harness.log.working', defaultMessage: 'Working…', description: 'Agent progress when the action has no name'});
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
    const {isStreaming = false, reasoningText, formatMessage = getIntl().formatMessage} = options;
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
            summary: formatGroupSummary(category, catEntries, formatMessage),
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
        headline = remaining > 0 ? formatMessage({
            id: 'agent_harness.log.more',
            defaultMessage: '{primary} · +{remaining} more',
            description: 'The first three activity summaries and the number of additional categories',
        }, {primary, remaining}) : primary;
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
            liveThoughtLine = buildLiveThoughtFromEntry(activeEntry, formatMessage);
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
