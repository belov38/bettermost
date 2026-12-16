// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentRuntimeRequest, AgentToolCall, AgentTurnItem} from '@mattermost/types/agent_harness';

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
};

export type WorkLogDisplayCategory = 'read' | 'edit' | 'command' | 'search' | 'web' | 'tool';

export type WorkLogDisplayEntry = {
    id: string;
    category: WorkLogDisplayCategory;
    label: string;
    status: string;
    errorDetail?: string;
    service?: string;
    action?: string;
    fileName?: string;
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

const GENERIC_SHELL_TITLES = new Set(['bash', 'shell', 'command', 'run_command', 'terminal', 'exec']);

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

function humanizeToolName(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
        return 'Completed step';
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
        return 'Completed step';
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

function extractPathFromArgs(args: Record<string, unknown> | undefined): string {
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
            return paths.length > 1 ? `${shortPath(paths[0])} +${paths.length - 1}` : shortPath(paths[0]);
        }
    }
    return '';
}

function extractCommandFromArgs(args: Record<string, unknown> | undefined): string {
    if (!args) {
        return '';
    }
    if (Array.isArray(args.command)) {
        return truncateText(args.command.map((p) => String(p)).join(' '), 52);
    }
    const raw = asString(args.command) || asString(args.cmd) || asString(args.CommandLine);
    return raw ? truncateText(raw, 52) : '';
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
    args?: Record<string, unknown>,
    fallbackTitle?: string,
): {category: WorkLogDisplayCategory; label: string} {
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
            label: cmd ? `Ran ${cmd}` : 'Ran shell command',
        };
    }

    if (kind === 'file_change' || key === 'edit' || key === 'write' || key === 'multiedit' || key === 'edit_file' || key === 'write_file' || key === 'notebookedit' || key === 'apply_patch') {
        if (fileLabel) {
            return {
                category: 'edit',
                label: `Updated ${fileLabel}`,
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
            label: usableTitle || 'Updated files',
        };
    }

    if (key === 'read' || key === 'read_file' || key === 'view_file' || key === 'cat') {
        return {
            category: 'read',
            label: fileLabel ? `Read ${fileLabel}` : 'Read file',
        };
    }

    if (key === 'grep' || key === 'glob' || key === 'grep_search' || key === 'find_by_name' || key === 'search' || key === 'list_dir' || key === 'ls') {
        if (queryLabel) {
            return {category: 'search', label: `Searched "${queryLabel}"`};
        }
        if (fileLabel) {
            return {category: 'search', label: `Browsed ${fileLabel}`};
        }
        return {category: 'search', label: 'Searched workspace'};
    }

    if (key === 'websearch' || key === 'web_search' || key === 'search_web') {
        return {
            category: 'web',
            label: queryLabel ? `Searched web for "${queryLabel}"` : 'Searched the web',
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
            label: host ? `Checked ${host}` : 'Checked web page',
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

function extractSafeFailureDetail(payload: Record<string, unknown> | undefined): string | undefined {
    if (!payload) {
        return undefined;
    }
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
            return truncateText(text, 100);
        }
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
    const fileName = extractPathFromArgs(args).split(/[\\/]/).pop();
    return {
        service,
        action: looksLikeSerializedJson(action) || looksLikeShellCommand(action) ? 'tool' : action,
        fileName,
    };
}

export function buildWorkLogEntries(
    stepItems: AgentTurnItem[],
    toolCalls: AgentToolCall[],
): WorkLogDisplayEntry[] {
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
        const {category, label} = buildHumanToolLabel(toolName, item.kind, mergedArgs, item.title);
        const isError = item.status === 'failed' || item.status === 'rejected';
        entries.push({
            id: item.id,
            ...stepContext(toolName, mergedArgs, payload),
            category,
            label,
            status: item.status || 'completed',
            errorDetail: isError ? extractSafeFailureDetail(payload) : undefined,
        });
    }

    for (const tc of toolCalls) {
        if (isHiddenToolCall(tc) || (tc.id && seenKeys.has(tc.id))) {
            continue;
        }
        const args = asRecord(tc.arguments);
        const {category, label} = buildHumanToolLabel(tc.name || 'tool', 'tool', args);
        const status = mapToolCallStatusLabel(tc.status);
        const isError = status === 'failed' || status === 'rejected';
        entries.push({
            id: tc.id,
            ...stepContext(tc.name, args),
            category,
            label,
            status,
            errorDetail: isError ? extractSafeFailureDetail(args) : undefined,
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
    return {id, header, question, options, multiSelect, allowFreeForm};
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
        return out;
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
    const kind = asString(special.kind).trim();
    const subpath = asString(special.subpath).trim();
    const rawPath = asString(special.path).trim();
    switch (kind) {
    case 'root':
        return 'Root filesystem (/)';
    case 'minimal':
        return 'Minimal system paths';
    case 'project_roots':
        return subpath ? `Project roots/${subpath}` : 'Project roots';
    case 'tmpdir':
        return 'Temp directory ($TMPDIR)';
    case 'slash_tmp':
        return '/tmp';
    case 'unknown':
        if (rawPath && subpath) {
            return `${rawPath}/${subpath}`;
        }
        return rawPath || subpath || 'Unknown special path';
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
        return pattern ? `Glob ${pattern}` : '';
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
        return `Glob ${fallbackPattern}`;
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
        return action ? `${humanizeToolName(action)} (move): ${pathDisplay}` : `Move: ${pathDisplay}`;
    }
    return action ? `${humanizeToolName(action)}: ${pathDisplay}` : `File: ${pathDisplay}`;
}

function summarizeFileChanges(raw: unknown): string[] {
    const lines: string[] = [];
    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item === 'string' && item.trim()) {
                lines.push(`File: ${item.trim()}`);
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
    const payload = asRecord(req.payload) ?? {};
    const args = getToolArguments(payload);

    const rawTitle = asString(payload.title).trim();
    const safeExplicitTitle = rawTitle && !isHiddenInternalToolName(rawTitle) ? rawTitle : '';

    const {service, action: rawToolName} = getToolIdentity(payload);
    const safeToolName = rawToolName && !isHiddenInternalToolName(rawToolName) ? humanizeToolName(rawToolName) : '';

    let title = safeExplicitTitle || (service ? fallbackTitle : safeToolName) || fallbackTitle;
    if (!safeExplicitTitle && !safeToolName && payload.approval_type === 'permissions') {
        title = 'Permission request';
    } else if (!safeExplicitTitle && !safeToolName && payload.approval_type === 'file_change') {
        title = 'File changes';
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
        details.push(`Path: ${blockedPath}`);
    }
    const grantRoot = asString(payload.grant_root).trim();
    if (grantRoot && grantRoot !== blockedPath) {
        details.push(`Folder: ${grantRoot}`);
    }
    const argPath = asString(args?.file_path) || asString(args?.filePath) || asString(args?.path);
    if (argPath.trim() && argPath.trim() !== blockedPath && argPath.trim() !== grantRoot) {
        details.push(`File: ${argPath.trim()}`);
    }
    const argUrl = asString(args?.url).trim();
    if (argUrl) {
        details.push(`URL: ${argUrl}`);
    }

    if (Array.isArray(payload.patterns) && payload.patterns.length > 0) {
        const patterns = payload.patterns.map((p) => String(p).trim()).filter(Boolean);
        for (const pattern of patterns) {
            details.push(`Scope: ${pattern}`);
        }
    }
    if (asString(payload.permission).trim()) {
        details.push(`Permission: ${humanizeToolName(asString(payload.permission))}`);
    }

    const dedupedDetails = Array.from(new Set(details));
    return {title, command, reason, details: dedupedDetails};
}
