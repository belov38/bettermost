// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {defineMessages, type IntlShape} from 'react-intl';

import type {AgentRuntimeRequest, AgentToolCall, AgentTurnItem} from '@mattermost/types/agent_harness';

import {getIntl} from 'utils/i18n';

type FormatMessage = IntlShape['formatMessage'];

export type ParsedQuestionOption = {
    label: string;
    description?: string;
};

export type ParsedQuestion = {
    id: string;
    header?: string;
    question: string;
    options: ParsedQuestionOption[];
    multiSelect: boolean;
    allowFreeForm: boolean;

    // The answer is parsed as a type or compared by another question's condition,
    // so it cannot also carry the paths of files.
    exactValue: boolean;
};

export type WorkLogDisplayCategory = 'read' | 'edit' | 'command' | 'search' | 'web' | 'tool';

export type WorkLogEntryDetails = {
    command?: string;
    cwd?: string;
    exitCode?: number;
    output?: string;
    error?: string;
    argumentsText?: string;
};

export type WorkLogDisplayEntry = {
    id: string;
    category: WorkLogDisplayCategory;
    label: string;
    status: string;
    errorDetail?: string;
    service?: string;
    action?: string;
    fileName?: string;
    commandSummary?: string;
    query?: string;
    webHost?: string;
    details?: WorkLogEntryDetails;
};

const HIDDEN_INTERNAL_TOOLS = new Set([
    'askuserquestion',
    'ask_user_question',
    'ask_question',
    'ask_user',
    'question',
    'user_input',
    'request_user_input',
    'exitplanmode',
    'exit_plan_mode',
    'exit_plan',
    'plan_exit',
    'enterplanmode',
    'enter_plan_mode',
    'enter_plan',
    'plan_enter',
    'todowrite',
    'todo_write',
    'todoread',
    'todo_read',
]);

const GENERIC_SHELL_TITLES = new Set(['bash', 'shell', 'shell_command', 'command', 'run_command', 'terminal', 'exec']);

const MAX_DETAIL_OUTPUT_CHARS = 16000;

const SENSITIVE_FIELD_RE = /content[_-]?bytes|password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential/i;

const SECRET_TEXT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
    [/(https?:\/\/)([^\s/@]+@)([^\s?#]+)/gi, '$1[REDACTED]@$3'],
    [/([?&](?:code|token|access_token|api_key|apikey|secret|password|key)=)[^&\s"'#]+/gi, '$1[REDACTED]'],
    [/\b(Bearer\s+)[^\s"',;]+/gi, '$1[REDACTED]'],
    [/\b(sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]'],
    [/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]'],
    [/(?<![A-Za-z0-9_-])(ya29\.[0-9A-Za-z._-]+)/g, '[REDACTED]'],
    [/\b(ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[REDACTED]'],
    [/\b(bmrt_[A-Za-z0-9._-]{16,}|bmlm_[A-Za-z0-9._-]{16,}|bmr_[A-Za-z0-9]{16,})\b/g, '[REDACTED]'],
    [/\b((?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|BETTERMOST_RUNNER_TOKEN|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)(?:\s*[:=]\s*|\s+--?\S+\s+))(?!Bearer\b)("[^"]*"|'[^']*'|[^\s"',;]+)/gi, '$1[REDACTED]'],
];

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'interrupted']);

export function redactSensitiveText(text: string): string {
    let out = text;
    for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) {
        out = out.replace(pattern, replacement);
    }
    return out;
}

function redactSensitiveValue(value: unknown, seen = new WeakSet<object>()): unknown {
    if (typeof value === 'string') {
        return redactSensitiveText(value);
    }
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);
    if (Array.isArray(value)) {
        return value.map((item) => redactSensitiveValue(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        out[key] = SENSITIVE_FIELD_RE.test(key) ? '••••••' : redactSensitiveValue(val, seen);
    }
    return out;
}

function isSecretToolName(name: string | undefined): boolean {
    if (!name) {
        return false;
    }
    const key = normalizeToolKey(name);
    const tail = key.split(/[./:]/).pop() || key;
    return tail === 'request_secret' ||
        tail === 'apply_secret_ref' ||
        tail.endsWith('_request_secret') ||
        tail.endsWith('_apply_secret_ref');
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return undefined;
}

export function getToolArguments(payload?: Record<string, unknown>) {
    for (const input of [payload?.arguments, payload?.input]) {
        try {
            const args = asRecord(typeof input === 'string' ? JSON.parse(input) : input);
            if (args) {
                return args;
            }
        } catch {
            // A partially streamed argument string is not ready for display.
        }
    }
    return undefined;
}

function normalizeToolKey(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
        return '';
    }

    // Strip mcp__server__ prefixes for matching.
    const parts = trimmed.split('__');
    const tail = parts[parts.length - 1] || trimmed;
    return tail.toLowerCase().replace(/[\s-]+/g, '_');
}

export function isHiddenInternalToolName(name: string | undefined): boolean {
    if (!name) {
        return false;
    }
    const key = normalizeToolKey(name);
    const compact = key.replace(/_/g, '');
    return HIDDEN_INTERNAL_TOOLS.has(key) || HIDDEN_INTERNAL_TOOLS.has(compact);
}

export function isHiddenTurnItem(item: AgentTurnItem): boolean {
    if (item.kind === 'text' || item.kind === 'reasoning' || item.kind === 'plan') {
        return true;
    }
    const payload = asRecord(item.payload);
    const toolName = asString(payload?.tool_name) || asString(payload?.toolName) || asString(payload?.name);
    if (isHiddenInternalToolName(toolName) || isHiddenInternalToolName(item.title)) {
        return true;
    }
    return false;
}

export function isHiddenToolCall(tc: AgentToolCall): boolean {
    const tcRecord = tc as unknown as Record<string, unknown>;
    if (tcRecord.user_interaction === 'select' || tcRecord.userInteraction === 'select') {
        return true;
    }
    return isHiddenInternalToolName(tc.name);
}

function shortPath(rawPath: string): string {
    const clean = rawPath.trim().replace(/\/+$/, '');
    if (!clean) {
        return '';
    }
    const parts = clean.split('/').filter(Boolean);
    if (parts.length <= 2) {
        return parts.join('/');
    }
    return parts.slice(-2).join('/');
}

function truncateText(text: string, maxLen = 56): string {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    if (oneLine.length <= maxLen) {
        return oneLine;
    }
    return `${oneLine.slice(0, maxLen - 1)}…`;
}

function looksLikeSerializedJson(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) {
        return false;
    }
    if ((trimmed.startsWith('{') && trimmed.includes(':')) || trimmed.startsWith('[')) {
        return true;
    }
    return false;
}

function looksLikeShellCommand(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed) {
        return false;
    }
    return (/^(\/bin\/|\/usr\/bin\/|(?:bash|sh|zsh|pwsh|powershell)\s+)/i).test(trimmed);
}

// Claude and ACP can either namespace the tool or provide the service separately.
// Only show a service if the event actually identified one.
export function getToolIdentity(payload: Record<string, unknown>) {
    const raw = (asString(payload.tool_name) || asString(payload.toolName) || asString(payload.name)).trim();
    const parts = raw.match(/^mcp(__|::)(.+?)\1(.+)$/i);
    const service = asString(payload.mcp_server).trim() || parts?.[2] || '';
    const action = asString(payload.mcp_tool).trim() || parts?.[3] || raw;
    return {service, action};
}

const detailLabels = defineMessages({
    read: {id: 'agent_harness.request.detail.read', defaultMessage: 'Read', description: 'Name of a known operation or permission in the technical details of an agent request'},
    write: {id: 'agent_harness.request.detail.write', defaultMessage: 'Write', description: 'Name of a known operation or permission in the technical details of an agent request'},
    read_write: {id: 'agent_harness.request.detail.read_write', defaultMessage: 'Read and write', description: 'Name of a known operation or permission in the technical details of an agent request'},
    file_system: {id: 'agent_harness.request.detail.file_system', defaultMessage: 'File system', description: 'Name of a known operation or permission in the technical details of an agent request'},
    filesystem: {id: 'agent_harness.request.detail.filesystem', defaultMessage: 'Filesystem', description: 'Name of a known operation or permission in the technical details of an agent request'},
    network: {id: 'agent_harness.request.detail.network', defaultMessage: 'Network', description: 'Name of a known operation or permission in the technical details of an agent request'},
    enabled: {id: 'agent_harness.request.detail.enabled', defaultMessage: 'Enabled', description: 'Name of a known operation or permission in the technical details of an agent request'},
    execute: {id: 'agent_harness.request.detail.execute', defaultMessage: 'Execute', description: 'Name of a known operation or permission in the technical details of an agent request'},
    add: {id: 'agent_harness.request.detail.add', defaultMessage: 'Add', description: 'Name of a known operation or permission in the technical details of an agent request'},
    delete: {id: 'agent_harness.request.detail.delete', defaultMessage: 'Delete', description: 'Name of a known operation or permission in the technical details of an agent request'},
    update: {id: 'agent_harness.request.detail.update', defaultMessage: 'Update', description: 'Name of a known operation or permission in the technical details of an agent request'},
    move: {id: 'agent_harness.request.detail.move', defaultMessage: 'Move', description: 'Name of a known operation or permission in the technical details of an agent request'},
    edit: {id: 'agent_harness.request.detail.edit', defaultMessage: 'Edit', description: 'Name of a known operation or permission in the technical details of an agent request'},
    create: {id: 'agent_harness.request.detail.create', defaultMessage: 'Create', description: 'Name of a known operation or permission in the technical details of an agent request'},
    permissions: {id: 'agent_harness.request.detail.permissions', defaultMessage: 'Permissions', description: 'Name of a known operation or permission in the technical details of an agent request'},
    shell: {id: 'agent_harness.request.detail.shell', defaultMessage: 'Shell', description: 'Name of a known operation or permission in the technical details of an agent request'},
    command: {id: 'agent_harness.request.detail.command', defaultMessage: 'Command', description: 'Name of a known operation or permission in the technical details of an agent request'},
    allow: {id: 'agent_harness.request.detail.allow', defaultMessage: 'Allow', description: 'Name of a known operation or permission in the technical details of an agent request'},
    deny: {id: 'agent_harness.request.detail.deny', defaultMessage: 'Deny', description: 'Name of a known operation or permission in the technical details of an agent request'},
    tool: {id: 'agent_harness.request.detail.tool', defaultMessage: 'Tool', description: 'Name of a known operation or permission in the technical details of an agent request'},
    file_change: {id: 'agent_harness.request.detail.file_change', defaultMessage: 'File changes', description: 'Name of a known operation or permission in the technical details of an agent request'},
});

function humanizeToolName(raw: string): string {
    const {formatMessage} = getIntl();
    const trimmed = raw.trim();
    const key = normalizeToolKey(trimmed);
    if (Object.hasOwn(detailLabels, key)) {
        return formatMessage(detailLabels[key as keyof typeof detailLabels]);
    }
    if (!trimmed) {
        return formatMessage({id: 'agent_harness.request.detail.completed', defaultMessage: 'Completed step', description: 'Technical detail of an action an agent is requesting permission to perform'});
    }
    if (trimmed.startsWith('/') || (/\s/).test(trimmed)) {
        return truncateText(trimmed, 80);
    }
    const parts = trimmed.split('__');
    const base = parts[parts.length - 1] || trimmed;
    const spaced = base.
        replace(/([a-z0-9])([A-Z])/g, '$1 $2').
        replace(/[_-]+/g, ' ').
        trim();
    if (!spaced) {
        return formatMessage({id: 'agent_harness.request.detail.completed', defaultMessage: 'Completed step', description: 'Technical detail of an action an agent is requesting permission to perform'});
    }
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

const GENERIC_FILE_CHANGE_TITLES = new Set([
    'file_change',
    'file change',
    'filechange',
    'edit',
    'write',
    'multiedit',
    'edit_file',
    'write_file',
    'apply_patch',
    'updated files',
]);

function extractPathsFromChangeCollection(raw: unknown): string[] {
    const out: string[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item === 'string' && item.trim()) {
                out.push(item.trim());
                continue;
            }
            const rec = asRecord(item);
            if (!rec) {
                continue;
            }
            const p = asString(rec.path) || asString(rec.file_path) || asString(rec.filePath) || asString(rec.filename) || asString(rec.file);
            if (p.trim()) {
                out.push(p.trim());
            }
        }
    } else if (asRecord(raw)) {
        for (const key of Object.keys(raw as Record<string, unknown>)) {
            if (key.trim()) {
                out.push(key.trim());
            }
        }
    }
    return out;
}

function extractPathFromArgs(args: Record<string, unknown> | undefined, showAdditionalFiles = true): string {
    if (!args) {
        return '';
    }
    const candidates = [
        args.file_path,
        args.filePath,
        args.path,
        args.target_file,
        args.targetFile,
        args.filename,
        args.file,
        args.blocked_path,
        args.grant_root,
    ];
    for (const c of candidates) {
        const s = asString(c).trim();
        if (s) {
            return shortPath(s);
        }
    }
    const changeCollections = [args.changes, args.file_changes, args.fileChanges, args.files];
    for (const col of changeCollections) {
        const paths = extractPathsFromChangeCollection(col);
        if (paths.length > 0) {
            return showAdditionalFiles && paths.length > 1 ? `${shortPath(paths[0])} +${paths.length - 1}` : shortPath(paths[0]);
        }
    }
    return '';
}

function extractRawCommand(
    args: Record<string, unknown> | undefined,
    payload?: Record<string, unknown>,
    fallbackTitle?: string,
    kind?: string,
    toolName?: string,
): string {
    const sources = [payload?.command, args?.command, args?.cmd, args?.CommandLine];
    for (const src of sources) {
        if (Array.isArray(src)) {
            const joined = src.map((p) => String(p)).join(' ').trim();
            if (joined) {
                return redactSensitiveText(joined);
            }
        } else if (typeof src === 'string' && src.trim()) {
            return redactSensitiveText(src.trim());
        }
    }
    if (kind === 'command' && fallbackTitle) {
        const trimmed = fallbackTitle.trim();
        if (trimmed && !isHiddenInternalToolName(trimmed) && !GENERIC_SHELL_TITLES.has(normalizeToolKey(trimmed))) {
            return redactSensitiveText(trimmed);
        }
    }
    if (toolName && looksLikeShellCommand(toolName)) {
        return redactSensitiveText(toolName.trim());
    }
    return '';
}

function extractCommandFromArgs(args: Record<string, unknown> | undefined): string {
    const raw = extractRawCommand(args);
    return raw ? truncateText(raw, 52) : '';
}

function truncateMultiline(text: string, maxChars = MAX_DETAIL_OUTPUT_CHARS): string {
    if (text.length <= maxChars) {
        return text;
    }
    return `${text.slice(0, maxChars)}\n…`;
}

function extractExitCode(payload?: Record<string, unknown>, args?: Record<string, unknown>): number | undefined {
    const resultObj = asRecord(payload?.result);
    const candidates = [
        payload?.exit_code,
        payload?.exitCode,
        resultObj?.exit_code,
        resultObj?.exitCode,
        args?.exit_code,
        args?.exitCode,
    ];
    for (const c of candidates) {
        if (typeof c === 'number' && Number.isFinite(c)) {
            return c;
        }
    }
    return undefined;
}

function formatResultContent(raw: unknown): string {
    if (typeof raw === 'string') {
        return raw.trim();
    }
    if (Array.isArray(raw)) {
        const parts: string[] = [];
        for (const item of raw) {
            if (typeof item === 'string' && item.trim()) {
                parts.push(item.trim());
            } else {
                const rec = asRecord(item);
                const t = asString(rec?.text).trim();
                if (t) {
                    parts.push(t);
                }
            }
        }
        if (parts.length > 0) {
            return parts.join('\n');
        }
    }
    const rec = asRecord(raw);
    if (rec) {
        const stdout = asString(rec.stdout);
        const stderr = asString(rec.stderr);
        if (stdout || stderr) {
            return [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n').trim();
        }
        const out = asString(rec.output);
        if (out.trim()) {
            return out.trim();
        }
    }
    return '';
}

function extractStepDetails(
    toolName: string,
    kind: string,
    payload: Record<string, unknown> | undefined,
    args: Record<string, unknown> | undefined,
    fallbackTitle?: string,
    liveResult?: string,
): WorkLogEntryDetails | undefined {
    if (isSecretToolName(toolName) || isSecretToolName(fallbackTitle)) {
        return undefined;
    }

    const command = extractRawCommand(args, payload, fallbackTitle, kind, toolName);
    const rawCwd = asString(payload?.cwd).trim() || asString(args?.cwd).trim();
    const cwd = rawCwd ? redactSensitiveText(rawCwd) : undefined;
    const exitCode = extractExitCode(payload, args);

    const resultObj = asRecord(payload?.result);
    const errorObj = asRecord(payload?.error);
    const resultErrorObj = asRecord(resultObj?.error);
    const errorCandidates = [
        payload?.error_message,
        payload?.error,
        errorObj?.message,
        payload?.message,
        resultObj?.error_message,
        resultObj?.error,
        resultErrorObj?.message,
        resultObj?.message,
    ];
    let error: string | undefined;
    for (const c of errorCandidates) {
        const text = asString(c).trim();
        if (text) {
            error = truncateMultiline(redactSensitiveText(text));
            break;
        }
    }

    const rawOutput = asString(payload?.output).trim() ||
        formatResultContent({stdout: payload?.stdout, stderr: payload?.stderr}) ||
        formatResultContent(payload?.result) ||
        (liveResult ? liveResult.trim() : '');
    const output = rawOutput ? truncateMultiline(redactSensitiveText(rawOutput)) : undefined;

    let argumentsText: string | undefined;
    if (!command) {
        const argSource = getToolArguments(payload) || (args && args !== payload ? args : undefined);
        if (argSource && Object.keys(argSource).length > 0) {
            try {
                const formatted = JSON.stringify(redactSensitiveValue(argSource), null, 2);
                if (formatted && formatted !== '{}') {
                    argumentsText = truncateMultiline(formatted);
                }
            } catch {
                // Ignore unserializable arguments
            }
        }
    }

    if (!command && !cwd && exitCode === undefined && !output && !error && !argumentsText) {
        return undefined;
    }

    return {
        ...(command ? {command: truncateMultiline(command, 4000)} : {}),
        ...(cwd ? {cwd} : {}),
        ...(typeof exitCode === 'number' ? {exitCode} : {}),
        ...(output ? {output} : {}),
        ...(error ? {error} : {}),
        ...(argumentsText ? {argumentsText} : {}),
    };
}

function reconcileEntryStatusForRun(
    entryStatus: string,
    runStatus: string | undefined,
    details: WorkLogEntryDetails | undefined,
    payload: Record<string, unknown> | undefined,
): string {
    if (!runStatus || !TERMINAL_RUN_STATUSES.has(runStatus)) {
        return entryStatus;
    }
    if (entryStatus !== 'running' && entryStatus !== 'pending') {
        return entryStatus;
    }
    if (runStatus === 'completed') {
        if ((details?.exitCode !== undefined && details.exitCode !== 0) || payload?.is_error === true) {
            return 'failed';
        }
        return 'completed';
    }
    return 'failed';
}

function extractQueryFromArgs(args: Record<string, unknown> | undefined): string {
    if (!args) {
        return '';
    }
    const raw = asString(args.pattern) || asString(args.query) || asString(args.Query) || asString(args.glob);
    return raw ? truncateText(raw, 40) : '';
}

function buildHumanToolLabel(
    toolName: string,
    kind: string,
    formatMessage: FormatMessage,
    args?: Record<string, unknown>,
    fallbackTitle?: string,
): Pick<WorkLogDisplayEntry, 'category' | 'label' | 'query' | 'webHost'> {
    const key = normalizeToolKey(toolName);
    const fileLabel = extractPathFromArgs(args);
    const cmdLabel = extractCommandFromArgs(args);
    const descLabel = asString(args?.description).trim() ? truncateText(asString(args?.description), 52) : '';
    const queryLabel = extractQueryFromArgs(args);

    if (
        kind === 'command' ||
        key === 'bash' ||
        key === 'shell' ||
        key === 'run_command' ||
        key === 'command' ||
        key === 'terminal' ||
        looksLikeShellCommand(toolName)
    ) {
        const usableTitle = fallbackTitle &&
            !isHiddenInternalToolName(fallbackTitle) &&
            !GENERIC_SHELL_TITLES.has(normalizeToolKey(fallbackTitle)) ?
            truncateText(fallbackTitle, 52) :
            '';
        const fallbackCmd = looksLikeShellCommand(toolName) ? truncateText(toolName, 52) : '';
        const cmd = cmdLabel || descLabel || usableTitle || fallbackCmd;
        return {
            category: 'command',
            label: cmd ? formatMessage({id: 'agent_harness.log.ran_command', defaultMessage: 'Ran {command}', description: 'Completed action in an agent activity log'}, {command: cmd}) :
                formatMessage({id: 'agent_harness.log.ran_shell', defaultMessage: 'Ran shell command', description: 'Completed action in an agent activity log'}),
        };
    }

    if (kind === 'file_change' || key === 'edit' || key === 'write' || key === 'multiedit' || key === 'edit_file' || key === 'write_file' || key === 'notebookedit' || key === 'apply_patch') {
        if (fileLabel) {
            return {
                category: 'edit',
                label: formatMessage({id: 'agent_harness.log.updated_file', defaultMessage: 'Updated {file}', description: 'Completed action in an agent activity log'}, {file: fileLabel}),
            };
        }
        const usableTitle = fallbackTitle &&
            fallbackTitle.trim() &&
            !isHiddenInternalToolName(fallbackTitle) &&
            !GENERIC_FILE_CHANGE_TITLES.has(normalizeToolKey(fallbackTitle)) ?
            truncateText(fallbackTitle, 56) :
            '';
        return {
            category: 'edit',
            label: usableTitle || formatMessage({id: 'agent_harness.log.updated_files', defaultMessage: 'Updated files', description: 'Completed action in an agent activity log'}),
        };
    }

    if (key === 'read' || key === 'read_file' || key === 'view_file' || key === 'cat') {
        return {
            category: 'read',
            label: fileLabel ? formatMessage({id: 'agent_harness.log.read_path', defaultMessage: 'Read {file}', description: 'Completed action in an agent activity log'}, {file: fileLabel}) :
                formatMessage({id: 'agent_harness.log.read_file', defaultMessage: 'Read file', description: 'Completed action in an agent activity log'}),
        };
    }

    if (key === 'grep' || key === 'glob' || key === 'grep_search' || key === 'find_by_name' || key === 'search' || key === 'list_dir' || key === 'ls') {
        if (queryLabel) {
            return {
                category: 'search',
                query: queryLabel,
                label: formatMessage({id: 'agent_harness.log.searched_query', defaultMessage: 'Searched "{query}"', description: 'Completed action in an agent activity log'}, {query: queryLabel}),
            };
        }
        if (fileLabel) {
            return {category: 'search', label: formatMessage({id: 'agent_harness.log.browsed', defaultMessage: 'Browsed {file}', description: 'Completed action in an agent activity log'}, {file: fileLabel})};
        }
        return {category: 'search', label: formatMessage({id: 'agent_harness.log.searched_workspace', defaultMessage: 'Searched workspace', description: 'Completed action in an agent activity log'})};
    }

    if (key === 'websearch' || key === 'web_search' || key === 'search_web') {
        return {
            category: 'web',
            query: queryLabel,
            label: queryLabel ? formatMessage({id: 'agent_harness.log.searched_web_query', defaultMessage: 'Searched web for "{query}"', description: 'Completed action in an agent activity log'}, {query: queryLabel}) :
                formatMessage({id: 'agent_harness.log.searched_web', defaultMessage: 'Searched the web', description: 'Completed action in an agent activity log'}),
        };
    }

    if (key === 'webfetch' || key === 'web_fetch' || key === 'fetch_url') {
        const rawUrl = asString(args?.url);
        let host = '';
        if (rawUrl) {
            try {
                host = new URL(rawUrl).hostname;
            } catch {
                host = truncateText(rawUrl, 40);
            }
        }
        return {
            category: 'web',
            webHost: host,
            label: host ? formatMessage({id: 'agent_harness.log.checked_host', defaultMessage: 'Checked {host}', description: 'Completed action in an agent activity log'}, {host}) :
                formatMessage({id: 'agent_harness.log.checked_web_page', defaultMessage: 'Checked web page', description: 'Completed action in an agent activity log'}),
        };
    }

    if (fallbackTitle && fallbackTitle.trim() && !isHiddenInternalToolName(fallbackTitle) && normalizeToolKey(fallbackTitle) !== key) {
        return {category: 'tool', label: truncateText(fallbackTitle, 56)};
    }
    if (fileLabel) {
        return {category: 'tool', label: `${humanizeToolName(toolName)} · ${fileLabel}`};
    }
    return {category: 'tool', label: humanizeToolName(toolName)};
}

function extractSafeFailureDetail(
    payload: Record<string, unknown> | undefined,
    exitCode?: number,
    formatMessage?: FormatMessage,
): string | undefined {
    if (payload) {
        const resultObj = asRecord(payload.result);
        const errorObj = asRecord(payload.error);
        const resultErrorObj = asRecord(resultObj?.error);
        const candidates = [
            payload.error_message,
            payload.error,
            errorObj?.message,
            payload.message,
            resultObj?.error_message,
            resultObj?.error,
            resultErrorObj?.message,
            resultObj?.message,
        ];
        for (const c of candidates) {
            const text = asString(c).trim();
            if (text && !looksLikeSerializedJson(text)) {
                return truncateText(redactSensitiveText(text), 100);
            }
        }
    }
    if (exitCode !== undefined && exitCode !== 0 && formatMessage) {
        return formatMessage({
            id: 'agent_harness.steps.exit_code_summary',
            defaultMessage: 'Exit code {code}',
            description: 'Short failure summary showing a shell command exit code',
        }, {code: exitCode});
    }
    return undefined;
}

export function mapToolCallStatusLabel(status?: number): string {
    switch (status) {
    case 0:
        return 'pending';
    case 1:
        return 'approved';
    case 2:
        return 'rejected';
    case 3:
        return 'failed';
    case 4:
        return 'completed';
    case 5:
        return 'running';
    default:
        return 'running';
    }
}

function stepContext(toolName: string, args?: Record<string, unknown>, payload?: Record<string, unknown>) {
    const {service, action} = getToolIdentity({...payload, tool_name: toolName});
    const fileName = extractPathFromArgs(args, false).split(/[\\/]/).pop();
    return {
        service,
        action: looksLikeSerializedJson(action) || looksLikeShellCommand(action) ? 'tool' : action,
        fileName,
    };
}

export type BuildWorkLogEntriesOptions = {
    runStatus?: string;
};

export function buildWorkLogEntries(
    stepItems: AgentTurnItem[],
    toolCalls: AgentToolCall[],
    formatMessage: FormatMessage = getIntl().formatMessage,
    options?: BuildWorkLogEntriesOptions,
): WorkLogDisplayEntry[] {
    const runStatus = options?.runStatus;
    const liveById = new Map<string, AgentToolCall>();
    for (const tc of toolCalls) {
        if (!isHiddenToolCall(tc) && tc.id) {
            liveById.set(tc.id, tc);
        }
    }

    const entries: WorkLogDisplayEntry[] = [];
    const seenKeys = new Set<string>();

    for (const item of stepItems) {
        if (isHiddenTurnItem(item)) {
            if (item.native_item_id) {
                seenKeys.add(item.native_item_id);
            }
            seenKeys.add(item.id);
            continue;
        }
        const matchKey = item.native_item_id || item.id;
        seenKeys.add(matchKey);
        seenKeys.add(item.id);

        const liveMatch = (item.native_item_id && liveById.get(item.native_item_id)) || liveById.get(item.id);
        const payload = asRecord(item.payload);
        const liveArgs = asRecord(liveMatch?.arguments);
        const persistedArgs = asRecord(payload?.arguments) || asRecord(payload?.input);
        const mergedArgs = persistedArgs ? {...liveArgs, ...persistedArgs} : (liveArgs || payload);
        const toolName = asString(payload?.tool_name) || asString(payload?.toolName) || asString(payload?.name) || liveMatch?.name || item.title || item.kind;
        const display = buildHumanToolLabel(toolName, item.kind, formatMessage, mergedArgs, item.title);
        const details = extractStepDetails(toolName, item.kind, payload, mergedArgs, item.title, liveMatch?.result);
        const status = reconcileEntryStatusForRun(item.status || 'completed', runStatus, details, payload);
        const isError = status === 'failed' || status === 'rejected';
        entries.push({
            id: item.id,
            ...stepContext(toolName, mergedArgs, payload),
            ...display,
            ...(details?.command ? {commandSummary: truncateText(details.command, 56)} : {}),
            ...(details ? {details} : {}),
            status,
            errorDetail: isError ? extractSafeFailureDetail(payload, details?.exitCode, formatMessage) : undefined,
        });
    }

    for (const tc of toolCalls) {
        if (isHiddenToolCall(tc) || (tc.id && seenKeys.has(tc.id))) {
            continue;
        }
        const args = asRecord(tc.arguments);
        const display = buildHumanToolLabel(tc.name || 'tool', 'tool', formatMessage, args);
        const details = extractStepDetails(tc.name || 'tool', display.category === 'command' ? 'command' : 'tool', undefined, args, undefined, tc.result);
        const status = reconcileEntryStatusForRun(mapToolCallStatusLabel(tc.status), runStatus, details, args);
        const isError = status === 'failed' || status === 'rejected';
        entries.push({
            id: tc.id,
            ...stepContext(tc.name, args),
            ...display,
            ...(details?.command ? {commandSummary: truncateText(details.command, 56)} : {}),
            ...(details ? {details} : {}),
            status,
            errorDetail: isError ? extractSafeFailureDetail(args, details?.exitCode, formatMessage) : undefined,
        });
    }

    return entries;
}

function parseAllowFreeForm(record: Record<string, unknown>, hasOptions: boolean): boolean {
    if (!hasOptions) {
        // An optionless question must always allow free-form text entry; `isOther: false`
        // only suppresses a custom alternative when preset options are present.
        return true;
    }
    if (record.allow_free_form === false || record.allowFreeForm === false || record.isOther === false) {
        return false;
    }
    return true;
}

function parseSingleQuestionRecord(q: Record<string, unknown>): ParsedQuestion | null {
    const question = asString(q.question).trim();
    if (!question) {
        return null;
    }
    const id = asString(q.id).trim() || question;
    const header = asString(q.header).trim() || undefined;
    const multiSelect = Boolean(q.multiSelect || q.multi_select);
    const rawOptions = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
    const options: ParsedQuestionOption[] = [];
    for (const opt of rawOptions) {
        if (!opt || typeof opt !== 'object') {
            continue;
        }
        const label = asString(opt.label).trim();
        if (!label) {
            continue;
        }
        options.push({
            label,
            description: asString(opt.description).trim() || undefined,
        });
    }
    const allowFreeForm = parseAllowFreeForm(q, options.length > 0);
    const exactValue = ['boolean', 'integer', 'number'].includes(asString(q.fieldType));
    return {id, header, question, options, multiSelect, allowFreeForm, exactValue};
}

export function extractQuestionsFromRequest(req: AgentRuntimeRequest): ParsedQuestion[] {
    const payload = asRecord(req.payload);
    if (!payload) {
        return [];
    }
    const rawQuestions = Array.isArray(payload.questions) ?
        (payload.questions as Array<Record<string, unknown>>) :
        [];
    const out: ParsedQuestion[] = [];
    for (const rawQ of rawQuestions) {
        if (!rawQ || typeof rawQ !== 'object') {
            continue;
        }
        const parsed = parseSingleQuestionRecord(rawQ);
        if (parsed) {
            out.push(parsed);
        }
    }
    if (out.length > 0) {
        const comparedIds = new Set(rawQuestions.flatMap((q) => (
            Array.isArray(q?.when) ? q.when.map((condition) => asString(asRecord(condition)?.field)) : []
        )));
        return out.map((q) => (comparedIds.has(q.id) ? {...q, exactValue: true} : q));
    }

    // Fallback: flat top-level {question, options, allow_free_form, multi_select} payload shape.
    if (asString(payload.question).trim()) {
        const parsed = parseSingleQuestionRecord(payload);
        if (parsed) {
            return [parsed];
        }
    }
    return [];
}

function formatFileSystemSpecialPath(special: Record<string, unknown>): string {
    const {formatMessage} = getIntl();
    const kind = asString(special.kind).trim();
    const subpath = asString(special.subpath).trim();
    const rawPath = asString(special.path).trim();
    switch (kind) {
    case 'root':
        return formatMessage({id: 'agent_harness.request.detail.root', defaultMessage: 'Root filesystem (/)', description: 'Technical detail of an action an agent is requesting permission to perform'});
    case 'minimal':
        return formatMessage({id: 'agent_harness.request.detail.minimal', defaultMessage: 'Minimal system paths', description: 'Technical detail of an action an agent is requesting permission to perform'});
    case 'project_roots':
        return subpath ? formatMessage({id: 'agent_harness.request.detail.project_subpath', defaultMessage: 'Project roots/{subpath}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {subpath}) :
            formatMessage({id: 'agent_harness.request.detail.project_roots', defaultMessage: 'Project roots', description: 'Technical detail of an action an agent is requesting permission to perform'});
    case 'tmpdir':
        return formatMessage({id: 'agent_harness.request.detail.tmpdir', defaultMessage: 'Temp directory ($TMPDIR)', description: 'Technical detail of an action an agent is requesting permission to perform'});
    case 'slash_tmp':
        return '/tmp';
    case 'unknown':
        if (rawPath && subpath) {
            return `${rawPath}/${subpath}`;
        }
        return rawPath || subpath || formatMessage({id: 'agent_harness.request.detail.unknown', defaultMessage: 'Unknown special path', description: 'Technical detail of an action an agent is requesting permission to perform'});
    default: {
        const label = kind ? humanizeToolName(kind) : '';
        if (label && subpath) {
            return `${label}/${subpath}`;
        }
        if (label && rawPath) {
            return `${label} (${rawPath})`;
        }
        return label || rawPath || subpath || '';
    }
    }
}

function formatFileSystemPath(raw: unknown): string {
    const {formatMessage} = getIntl();
    if (typeof raw === 'string') {
        return raw.trim();
    }
    const rec = asRecord(raw);
    if (!rec) {
        return '';
    }
    const type = asString(rec.type).trim();
    if (type === 'path') {
        return asString(rec.path).trim();
    }
    if (type === 'glob_pattern') {
        const pattern = asString(rec.pattern).trim();
        return pattern ? formatMessage({id: 'agent_harness.request.detail.pattern', defaultMessage: 'Glob {pattern}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {pattern}) : '';
    }
    if (type === 'special') {
        const specialVal = asRecord(rec.value);
        if (specialVal) {
            return formatFileSystemSpecialPath(specialVal);
        }
        const specialStr = asString(rec.value).trim();
        return specialStr ? humanizeToolName(specialStr) : '';
    }
    if (asString(rec.kind).trim()) {
        return formatFileSystemSpecialPath(rec);
    }
    const fallbackPattern = asString(rec.pattern).trim();
    if (fallbackPattern) {
        return formatMessage({id: 'agent_harness.request.detail.pattern', defaultMessage: 'Glob {pattern}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {pattern: fallbackPattern});
    }
    return asString(rec.path).trim();
}

function formatPermissionTarget(entry: unknown, prefix: string): string[] {
    if (typeof entry === 'string') {
        const trimmed = entry.trim();
        return trimmed ? [`${prefix}: ${trimmed}`] : [];
    }
    if (typeof entry === 'number' || typeof entry === 'boolean') {
        return [`${prefix}: ${String(entry)}`];
    }
    const rec = asRecord(entry);
    if (!rec) {
        return [];
    }
    const target = (
        formatFileSystemPath(rec.path) ||
        asString(rec.file_path) ||
        asString(rec.filePath) ||
        asString(rec.root) ||
        asString(rec.directory) ||
        asString(rec.dir) ||
        asString(rec.target) ||
        asString(rec.pattern) ||
        asString(rec.domain) ||
        asString(rec.host) ||
        asString(rec.url) ||
        asString(rec.name)
    ).trim();
    const access = (
        asString(rec.access) ||
        asString(rec.mode) ||
        asString(rec.permission) ||
        asString(rec.action) ||
        asString(rec.kind) ||
        asString(rec.type)
    ).trim();
    if (target) {
        const accessPart = access ? ` · ${humanizeToolName(access)}` : '';
        return [`${prefix}${accessPart}: ${target}`];
    }
    const parts: string[] = [];
    for (const [k, v] of Object.entries(rec)) {
        if (v === undefined || v === null || v === false) {
            continue;
        }
        if (v === true) {
            parts.push(humanizeToolName(k));
        } else if (typeof v === 'string' && v.trim()) {
            parts.push(`${humanizeToolName(k)} ${v.trim()}`);
        } else if (typeof v === 'number') {
            parts.push(`${humanizeToolName(k)} ${v}`);
        } else if (Array.isArray(v)) {
            const nested = v.flatMap((child) => formatPermissionTarget(child, `${prefix} · ${humanizeToolName(k)}`));
            if (nested.length > 0) {
                parts.push(...nested);
            }
        } else if (asRecord(v)) {
            const nested = formatPermissionTarget(v, `${prefix} · ${humanizeToolName(k)}`);
            if (nested.length > 0) {
                parts.push(...nested);
            }
        }
    }
    return parts.length > 0 ? [`${prefix}: ${parts.join(', ')}`] : [];
}

function summarizePermissionsObject(perms: Record<string, unknown>): string[] {
    const lines: string[] = [];
    for (const [scope, val] of Object.entries(perms)) {
        if (val === undefined || val === null || val === false) {
            continue;
        }
        const scopeLabel = humanizeToolName(scope);
        if (val === true) {
            lines.push(scopeLabel);
        } else if (typeof val === 'string' && val.trim()) {
            lines.push(`${scopeLabel}: ${val.trim()}`);
        } else if (Array.isArray(val) && val.length > 0) {
            for (const item of val) {
                lines.push(...formatPermissionTarget(item, scopeLabel));
            }
        } else if (asRecord(val)) {
            const sub = asRecord(val)!;
            const beforeCount = lines.length;
            for (const [k, v] of Object.entries(sub)) {
                if (v === undefined || v === null || v === false) {
                    continue;
                }
                const subKey = normalizeToolKey(k);
                const subPrefix = (subKey === 'entries' || subKey === 'items' || subKey === 'rules' || subKey === 'paths') ?
                    scopeLabel :
                    `${scopeLabel} · ${humanizeToolName(k)}`;
                if (v === true) {
                    lines.push(subPrefix);
                } else if (typeof v === 'string' && v.trim()) {
                    lines.push(`${subPrefix}: ${v.trim()}`);
                } else if (typeof v === 'number') {
                    lines.push(`${subPrefix}: ${v}`);
                } else if (Array.isArray(v) && v.length > 0) {
                    for (const item of v) {
                        lines.push(...formatPermissionTarget(item, subPrefix));
                    }
                } else if (asRecord(v)) {
                    lines.push(...formatPermissionTarget(v, subPrefix));
                }
            }
            if (lines.length === beforeCount) {
                lines.push(scopeLabel);
            }
        }
    }
    return lines;
}

function formatFileChangeEntry(filePath: string, infoRec?: Record<string, unknown>): string {
    const {formatMessage} = getIntl();
    const kindRec = infoRec ? asRecord(infoRec.kind) : undefined;
    const action = (
        (infoRec ? asString(infoRec.type) : '') ||
        (kindRec ? asString(kindRec.type) : '') ||
        (infoRec ? asString(infoRec.kind) : '') ||
        (infoRec ? asString(infoRec.action) : '')
    ).trim();
    const movePath = (
        (infoRec ? (asString(infoRec.move_path) || asString(infoRec.movePath)) : '') ||
        (kindRec ? (asString(kindRec.move_path) || asString(kindRec.movePath)) : '')
    ).trim();
    const pathDisplay = movePath && movePath !== filePath ? `${filePath} → ${movePath}` : filePath;
    if (movePath && movePath !== filePath) {
        return action ? formatMessage({id: 'agent_harness.request.detail.move_action', defaultMessage: '{action} (move): {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {action: humanizeToolName(action), path: pathDisplay}) :
            formatMessage({id: 'agent_harness.request.detail.move_file', defaultMessage: 'Move: {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {path: pathDisplay});
    }
    return action ? `${humanizeToolName(action)}: ${pathDisplay}` :
        formatMessage({id: 'agent_harness.request.detail.file_path', defaultMessage: 'File: {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {path: pathDisplay});
}

function summarizeFileChanges(raw: unknown): string[] {
    const lines: string[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item === 'string' && item.trim()) {
                lines.push(formatFileChangeEntry(item.trim()));
                continue;
            }
            const rec = asRecord(item);
            if (!rec) {
                continue;
            }
            const p = (asString(rec.path) || asString(rec.file_path) || asString(rec.filePath) || asString(rec.filename)).trim();
            if (!p) {
                continue;
            }
            lines.push(formatFileChangeEntry(p, rec));
        }
        return lines;
    }
    const rec = asRecord(raw);
    if (!rec) {
        return lines;
    }
    for (const [filePath, info] of Object.entries(rec)) {
        const trimmedPath = filePath.trim();
        if (!trimmedPath) {
            continue;
        }
        lines.push(formatFileChangeEntry(trimmedPath, asRecord(info)));
    }
    return lines;
}

export function getRuntimeRequestMeta(req: AgentRuntimeRequest, fallbackTitle: string): {
    title: string;
    command: string;
    reason: string;
    details: string[];
} {
    const {formatMessage} = getIntl();
    const payload = asRecord(req.payload) ?? {};
    const args = getToolArguments(payload);

    const rawTitle = asString(payload.title).trim();
    const safeExplicitTitle = rawTitle && !isHiddenInternalToolName(rawTitle) ? rawTitle : '';

    const {service, action: rawToolName} = getToolIdentity(payload);
    const safeToolName = rawToolName && !isHiddenInternalToolName(rawToolName) ? humanizeToolName(rawToolName) : '';

    let title = safeExplicitTitle || (service ? fallbackTitle : safeToolName) || fallbackTitle;
    if (!safeExplicitTitle && !safeToolName && payload.approval_type === 'permissions') {
        title = formatMessage({id: 'agent_harness.request.detail.permission_request', defaultMessage: 'Permission request', description: 'Technical detail of an action an agent is requesting permission to perform'});
    } else if (!safeExplicitTitle && !safeToolName && payload.approval_type === 'file_change') {
        title = formatMessage(detailLabels.file_change);
    }

    const topCommand = Array.isArray(payload.command) ?
        payload.command.map((part) => String(part)).join(' ') :
        asString(payload.command);
    const nestedCommand = Array.isArray(args?.command) ?
        (args?.command as unknown[]).map((part) => String(part)).join(' ') :
        (asString(args?.command) || asString(args?.cmd) || asString(args?.CommandLine));
    const command = (topCommand || nestedCommand).trim();

    const reason = (
        asString(payload.decision_reason) ||
        asString(payload.reason) ||
        asString(payload.description) ||
        asString(payload.prompt) ||
        asString(args?.description)
    ).trim();

    const details: string[] = [];

    const perms = asRecord(payload.permissions);
    if (perms) {
        details.push(...summarizePermissionsObject(perms));
    }

    if (payload.file_changes !== undefined) {
        details.push(...summarizeFileChanges(payload.file_changes));
    }
    if (payload.fileChanges !== undefined) {
        details.push(...summarizeFileChanges(payload.fileChanges));
    }
    if (payload.changes !== undefined) {
        details.push(...summarizeFileChanges(payload.changes));
    }

    const blockedPath = asString(payload.blocked_path).trim();
    if (blockedPath) {
        details.push(formatMessage({id: 'agent_harness.request.detail.path', defaultMessage: 'Path: {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {path: blockedPath}));
    }
    const grantRoot = asString(payload.grant_root).trim();
    if (grantRoot && grantRoot !== blockedPath) {
        details.push(formatMessage({id: 'agent_harness.request.detail.folder', defaultMessage: 'Folder: {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {path: grantRoot}));
    }
    const argPath = asString(args?.file_path) || asString(args?.filePath) || asString(args?.path);
    if (argPath.trim() && argPath.trim() !== blockedPath && argPath.trim() !== grantRoot) {
        details.push(formatMessage({id: 'agent_harness.request.detail.file_path', defaultMessage: 'File: {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {path: argPath.trim()}));
    }
    const argUrl = asString(args?.url).trim();
    if (argUrl) {
        details.push(`URL: ${argUrl}`);
    }

    if (Array.isArray(payload.patterns) && payload.patterns.length > 0) {
        const patterns = payload.patterns.map((p) => String(p).trim()).filter(Boolean);
        for (const pattern of patterns) {
            details.push(formatMessage({id: 'agent_harness.request.detail.scope', defaultMessage: 'Scope: {path}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {path: pattern}));
        }
    }
    if (asString(payload.permission).trim()) {
        details.push(formatMessage({id: 'agent_harness.request.detail.permission', defaultMessage: 'Permission: {permission}', description: 'Technical detail of an action an agent is requesting permission to perform'}, {permission: humanizeToolName(asString(payload.permission))}));
    }

    const dedupedDetails = Array.from(new Set(details));
    return {title, command, reason, details: dedupedDetails};
}
