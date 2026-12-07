// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentHtmlArtifact, AgentTurnItem} from '@agents/types';

const ARTIFACT_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const FENCE_RE = /```bettermost-html-artifact\s*\n([\s\S]*?)```/gi;

function isValidArtifactId(value: unknown): value is string {
    return typeof value === 'string' && ARTIFACT_ID_RE.test(value.trim());
}

function asNonEmptyString(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function parseJsonValue(raw: unknown): unknown {
    if (typeof raw !== 'string') {
        return raw;
    }
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        return raw;
    }
    try {
        return JSON.parse(trimmed);
    } catch {
        return raw;
    }
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
    const parsed = parseJsonValue(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
    }
    return null;
}

function clampHeight(raw: unknown): number | undefined {
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
        return undefined;
    }
    return Math.max(180, Math.min(520, Math.round(n)));
}

function isHtmlRenderToolName(name: string): boolean {
    const lower = name.trim().toLowerCase();
    return lower === 'html_render' || lower.endsWith('__html_render') || lower.endsWith('.html_render') || lower.endsWith('/html_render');
}

function extractFromExplicitArtifactObject(
    record: Record<string, unknown> | null,
    allowPlainId: boolean,
): AgentHtmlArtifact | null {
    if (!record) {
        return null;
    }
    const rawId = record.artifact_id ?? record.artifactId ?? (allowPlainId ? record.id : undefined);
    const id = asNonEmptyString(rawId);
    if (!isValidArtifactId(id)) {
        return null;
    }
    const title = asNonEmptyString(record.title || record.name) || 'Interactive view';
    const description = asNonEmptyString(record.description || record.summary) || undefined;
    const height = clampHeight(record.height);
    return {id, title, description, height};
}

function extractFromMcpResultPayload(rawResult: unknown): AgentHtmlArtifact | null {
    const parsed = parseJsonValue(rawResult);
    if (!parsed) {
        return null;
    }

    // Direct JSON object: {artifact_id: "...", title?: "...", height?: 320}
    if (typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const direct = extractFromExplicitArtifactObject(obj, false);
        if (direct) {
            return direct;
        }

        // MCP envelope: {content: [{type: 'text', text: '{"artifact_id":"..."}'}]}
        if (Array.isArray(obj.content)) {
            for (const block of obj.content) {
                const blockObj = parseJsonObject(block);
                if (blockObj && typeof blockObj.text === 'string') {
                    const nested = extractFromMcpResultPayload(blockObj.text);
                    if (nested) {
                        return nested;
                    }
                }
            }
        }
        return null;
    }

    // Raw MCP content array: [{type: 'text', text: '{"artifact_id":"..."}'}]
    if (Array.isArray(parsed)) {
        for (const item of parsed) {
            const itemObj = parseJsonObject(item);
            if (itemObj && typeof itemObj.text === 'string') {
                const nested = extractFromMcpResultPayload(itemObj.text);
                if (nested) {
                    return nested;
                }
            }
            const direct = extractFromExplicitArtifactObject(itemObj, false);
            if (direct) {
                return direct;
            }
        }
        return null;
    }

    // Plain text string containing serialized JSON with artifact_id
    if (typeof parsed === 'string') {
        const match = (/"artifact_id"\s*:\s*"([a-zA-Z0-9_-]{8,64})"/).exec(parsed);
        if (match?.[1]) {
            return {id: match[1], title: 'Interactive view'};
        }
    }

    return null;
}

function extractFromToolCallLike(toolCall: unknown): AgentHtmlArtifact | null {
    const obj = parseJsonObject(toolCall);
    if (!obj) {
        return null;
    }
    const canonicalNames = [
        asNonEmptyString(obj.tool_name),
        asNonEmptyString(obj.toolName),
        asNonEmptyString(obj.name),
    ].filter((n): n is string => Boolean(n));
    if (canonicalNames.length === 0 || !canonicalNames.some((n) => isHtmlRenderToolName(n))) {
        return null;
    }

    const argsObj = parseJsonObject(obj.arguments) || parseJsonObject(obj.input);
    const resultArtifact =
        extractFromMcpResultPayload(obj.result) ||
        extractFromMcpResultPayload(obj.output) ||
        extractFromMcpResultPayload(obj.data) ||
        extractFromExplicitArtifactObject(obj, false);

    if (!resultArtifact) {
        return null;
    }

    return {
        ...resultArtifact,
        title: resultArtifact.title === 'Interactive view' && argsObj ?
            (asNonEmptyString(argsObj.title) || resultArtifact.title) :
            resultArtifact.title,
        height: resultArtifact.height ?? (argsObj ? clampHeight(argsObj.height) : undefined),
    };
}

export function stripHtmlArtifactFences(text: string): {cleanedText: string; artifacts: AgentHtmlArtifact[]} {
    if (!text) {
        return {cleanedText: '', artifacts: []};
    }
    const artifacts: AgentHtmlArtifact[] = [];
    const seen = new Set<string>();
    let removedAny = false;

    const replaced = text.replace(FENCE_RE, (_full, body: string) => {
        removedAny = true;
        const parsed = parseJsonObject(body);
        const artifact = extractFromExplicitArtifactObject(parsed, true);
        if (artifact && !seen.has(artifact.id)) {
            seen.add(artifact.id);
            artifacts.push(artifact);
        }
        return '';
    });

    if (!removedAny) {
        return {cleanedText: text, artifacts};
    }

    return {
        cleanedText: replaced.replace(/\n{3,}/g, '\n\n').trim(),
        artifacts,
    };
}

export function extractHtmlArtifacts(options: {
    message?: string;
    toolCallsProp?: unknown;
    turnItems?: AgentTurnItem[];
}): {cleanedMessage: string; artifacts: AgentHtmlArtifact[]} {
    const artifacts: AgentHtmlArtifact[] = [];
    const seen = new Set<string>();

    const push = (artifact: AgentHtmlArtifact | null) => {
        if (!artifact || seen.has(artifact.id)) {
            return;
        }
        seen.add(artifact.id);
        artifacts.push(artifact);
    };

    // 1. Extract from harness turn items (tool_call items only)
    for (const item of options.turnItems ?? []) {
        if (!item || item.kind !== 'tool_call') {
            continue;
        }
        if (item.payload) {
            push(extractFromToolCallLike({...item.payload, title: item.title}));
        }
    }

    // 2. Extract from post.props.tool_calls (JSON string or array)
    let rawToolCalls: unknown[] = [];
    if (Array.isArray(options.toolCallsProp)) {
        rawToolCalls = options.toolCallsProp;
    } else if (typeof options.toolCallsProp === 'string' && options.toolCallsProp.trim()) {
        try {
            const parsed = JSON.parse(options.toolCallsProp);
            if (Array.isArray(parsed)) {
                rawToolCalls = parsed;
            }
        } catch {
            // ignore malformed tool_calls JSON
        }
    }
    for (const tc of rawToolCalls) {
        push(extractFromToolCallLike(tc));
    }

    // 3. Extract from ```bettermost-html-artifact``` fenced blocks in message
    const {cleanedText, artifacts: fenceArtifacts} = stripHtmlArtifactFences(options.message ?? '');
    for (const art of fenceArtifacts) {
        push(art);
    }

    return {cleanedMessage: cleanedText, artifacts};
}
