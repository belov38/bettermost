// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useSelector} from 'react-redux';

import {
    ArrowCollapseIcon,
    ArrowExpandIcon,
    DownloadOutlineIcon,
    FileTextOutlineIcon,
    ShareVariantOutlineIcon,
} from '@mattermost/compass-icons/components';
import type {AgentToolCall} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';
import {getTheme} from 'mattermost-redux/selectors/entities/preferences';

import type {GlobalState} from 'types/store';

import './html_render_card.scss';

export const HTML_RENDER_MIN_HEIGHT = 240;
export const HTML_RENDER_MAX_HEIGHT = 900;
export const HTML_RENDER_DEFAULT_HEIGHT = 480;
export const HTML_ARTIFACT_FENCE_LANG = 'bettermost-html-artifact';

const ARTIFACT_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const ARTIFACT_FENCE_REGEX = /```bettermost-html-artifact[ \t]*\r?\n([\s\S]*?)\r?\n```/g;

export type HTMLRenderThemeMode = 'light' | 'dark';

export type HTMLArtifactReference = {
    artifactId: string;
    title: string;
    channelId?: string;
    height?: number;
};

export type ExtractedHTMLArtifactsResult = {
    artifacts: HTMLArtifactReference[];
    cleanedText: string;
};

export type HTMLRenderCardProps = {
    artifactId: string;
    title?: string;
    channelId?: string;
    initialHeight?: number;
    themeOverride?: HTMLRenderThemeMode;
    className?: string;
    onShareToChannel?: (artifact: HTMLArtifactReference) => void;
};

export function clampHTMLRenderHeight(height: number): number {
    if (!Number.isFinite(height)) {
        return HTML_RENDER_DEFAULT_HEIGHT;
    }
    return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(height)));
}

export function resolveThemeAppearance(centerChannelBg?: string): HTMLRenderThemeMode {
    if (!centerChannelBg) {
        return 'light';
    }
    const hex = centerChannelBg.trim().replace(/^#/, '');
    let r = 255;
    let g = 255;
    let b = 255;
    if ((/^[0-9a-fA-F]{6}$/).test(hex)) {
        r = parseInt(hex.slice(0, 2), 16);
        g = parseInt(hex.slice(2, 4), 16);
        b = parseInt(hex.slice(4, 6), 16);
    } else if ((/^[0-9a-fA-F]{3}$/).test(hex)) {
        r = parseInt(hex[0] + hex[0], 16);
        g = parseInt(hex[1] + hex[1], 16);
        b = parseInt(hex[2] + hex[2], 16);
    } else {
        return 'light';
    }
    const luminance = ((0.299 * r) + (0.587 * g) + (0.114 * b)) / 255;
    return luminance < 0.5 ? 'dark' : 'light';
}

export function getHTMLArtifactUrl(
    artifactId: string,
    options?: {theme?: HTMLRenderThemeMode; download?: boolean},
): string {
    const baseRoute = Client4.getBaseRoute() || '/api/v4';
    const params = new URLSearchParams();
    params.set('theme', options?.theme === 'dark' ? 'dark' : 'light');
    if (options?.download) {
        params.set('download', '1');
    }
    return `${baseRoute}/harness/artifacts/${encodeURIComponent(artifactId)}?${params.toString()}`;
}

export function extractHTMLArtifactsFromText(text: string): ExtractedHTMLArtifactsResult {
    if (!text || !text.includes(HTML_ARTIFACT_FENCE_LANG)) {
        return {artifacts: [], cleanedText: text || ''};
    }

    const artifacts: HTMLArtifactReference[] = [];
    const seenIds = new Set<string>();

    const cleaned = text.replace(ARTIFACT_FENCE_REGEX, (fullMatch, rawBody: string) => {
        try {
            const parsed = JSON.parse(rawBody.trim()) as Record<string, unknown>;
            if (!parsed || typeof parsed !== 'object') {
                return fullMatch;
            }
            let rawId = '';
            if (typeof parsed.artifact_id === 'string') {
                rawId = parsed.artifact_id.trim();
            } else if (typeof parsed.artifactId === 'string') {
                rawId = parsed.artifactId.trim();
            }
            if (!rawId || !ARTIFACT_ID_REGEX.test(rawId)) {
                return fullMatch;
            }
            const rawTitle = typeof parsed.title === 'string' ? parsed.title.trim() : '';
            let rawChannelId = '';
            if (typeof parsed.channel_id === 'string') {
                rawChannelId = parsed.channel_id.trim();
            } else if (typeof parsed.channelId === 'string') {
                rawChannelId = parsed.channelId.trim();
            }
            const rawHeight = typeof parsed.height === 'number' && Number.isFinite(parsed.height) ?
                clampHTMLRenderHeight(parsed.height) :
                undefined;

            if (!seenIds.has(rawId)) {
                seenIds.add(rawId);
                artifacts.push({
                    artifactId: rawId,
                    title: rawTitle || 'HTML Deliverable',
                    ...(rawChannelId ? {channelId: rawChannelId} : {}),
                    ...(rawHeight === undefined ? {} : {height: rawHeight}),
                });
            }
            return '';
        } catch {
            return fullMatch;
        }
    });

    const cleanedText = cleaned.replace(/\n{3,}/g, '\n\n').trim();
    return {artifacts, cleanedText};
}

function isHTMLRenderToolName(name: string | undefined): boolean {
    if (!name) {
        return false;
    }
    const lower = name.trim().toLowerCase();
    return lower === 'html_render' ||
        lower.endsWith('__html_render') ||
        lower.endsWith('.html_render') ||
        lower.endsWith('/html_render') ||
        lower.endsWith(':html_render');
}

function parseHTMLArtifactPayload(raw: unknown): HTMLArtifactReference | null {
    if (!raw) {
        return null;
    }
    let obj: Record<string, unknown> | null = null;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) {
            return null;
        }
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    const nested = parseHTMLArtifactPayload(item);
                    if (nested) {
                        return nested;
                    }
                }
                return null;
            }
            if (parsed && typeof parsed === 'object') {
                obj = parsed as Record<string, unknown>;
            }
        } catch {
            return null;
        }
    } else if (Array.isArray(raw)) {
        for (const item of raw) {
            const nested = parseHTMLArtifactPayload(item);
            if (nested) {
                return nested;
            }
        }
        return null;
    } else if (typeof raw === 'object') {
        obj = raw as Record<string, unknown>;
    }
    if (!obj) {
        return null;
    }

    // Handle MCP ToolResult envelopes: {content: [{type: 'text', text: '{"artifact_id":...}'}]}
    if (Array.isArray(obj.content)) {
        for (const block of obj.content) {
            if (block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string') {
                const nested = parseHTMLArtifactPayload((block as Record<string, unknown>).text);
                if (nested) {
                    return nested;
                }
            }
        }
    }
    if (typeof obj.text === 'string' && !obj.artifact_id && !obj.artifactId) {
        const nested = parseHTMLArtifactPayload(obj.text);
        if (nested) {
            return nested;
        }
    }

    let rawId = '';
    if (typeof obj.artifact_id === 'string') {
        rawId = obj.artifact_id.trim();
    } else if (typeof obj.artifactId === 'string') {
        rawId = obj.artifactId.trim();
    }
    if (!rawId || !ARTIFACT_ID_REGEX.test(rawId)) {
        return null;
    }
    const rawTitle = typeof obj.title === 'string' ? obj.title.trim() : '';
    let rawChannelId = '';
    if (typeof obj.channel_id === 'string') {
        rawChannelId = obj.channel_id.trim();
    } else if (typeof obj.channelId === 'string') {
        rawChannelId = obj.channelId.trim();
    }
    const rawHeight = typeof obj.height === 'number' && Number.isFinite(obj.height) ?
        clampHTMLRenderHeight(obj.height) :
        undefined;
    return {
        artifactId: rawId,
        title: rawTitle || 'HTML Deliverable',
        ...(rawChannelId ? {channelId: rawChannelId} : {}),
        ...(rawHeight === undefined ? {} : {height: rawHeight}),
    };
}

/**
 * Automatically extracts published HTML deliverables from completed `html_render` tool call
 * results so widgets render inline in the reply even when the agent omits a markdown marker.
 */
export function extractHTMLArtifactsFromToolCalls(toolCalls?: readonly AgentToolCall[]): HTMLArtifactReference[] {
    if (!toolCalls || toolCalls.length === 0) {
        return [];
    }
    const artifacts: HTMLArtifactReference[] = [];
    const seenIds = new Set<string>();
    for (const tc of toolCalls) {
        if (!tc || !isHTMLRenderToolName(tc.name)) {
            continue;
        }
        const parsed = parseHTMLArtifactPayload(tc.result);
        if (!parsed || seenIds.has(parsed.artifactId)) {
            continue;
        }
        seenIds.add(parsed.artifactId);
        artifacts.push(parsed);
    }
    return artifacts;
}

export function mergeHTMLArtifacts(
    primary: readonly HTMLArtifactReference[],
    secondary: readonly HTMLArtifactReference[],
): HTMLArtifactReference[] {
    if (primary.length === 0) {
        return [...secondary];
    }
    if (secondary.length === 0) {
        return [...primary];
    }
    const merged: HTMLArtifactReference[] = [];
    const seen = new Set<string>();
    for (const item of [...primary, ...secondary]) {
        if (!seen.has(item.artifactId)) {
            seen.add(item.artifactId);
            merged.push(item);
        }
    }
    return merged;
}

export const HTMLRenderCard: React.FC<HTMLRenderCardProps> = ({
    artifactId,
    title,
    channelId,
    initialHeight,
    themeOverride,
    className,
    onShareToChannel,
}) => {
    const {formatMessage} = useIntl();
    const mattermostTheme = useSelector((state: GlobalState) => {
        try {
            return getTheme(state);
        } catch {
            return undefined;
        }
    });

    const resolvedTheme: HTMLRenderThemeMode = useMemo(() => {
        if (themeOverride) {
            return themeOverride;
        }
        return resolveThemeAppearance(mattermostTheme?.centerChannelBg);
    }, [themeOverride, mattermostTheme?.centerChannelBg]);

    const displayTitle = (title || '').trim() || formatMessage({
        id: 'agent_harness.html_render.default_title',
        defaultMessage: 'HTML Deliverable',
    });

    const frameHeight = useMemo(
        () => (initialHeight === undefined ? HTML_RENDER_DEFAULT_HEIGHT : clampHTMLRenderHeight(initialHeight)),
        [initialHeight],
    );
    const [loaded, setLoaded] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);

    const iframeSrc = useMemo(
        () => getHTMLArtifactUrl(artifactId, {theme: resolvedTheme}),
        [artifactId, resolvedTheme],
    );
    const downloadHref = useMemo(
        () => getHTMLArtifactUrl(artifactId, {theme: resolvedTheme, download: true}),
        [artifactId, resolvedTheme],
    );

    useEffect(() => {
        if (!isFullscreen) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setIsFullscreen(false);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [isFullscreen]);

    const handleToggleFullscreen = useCallback(() => {
        setIsFullscreen((prev) => !prev);
    }, []);

    const handleShareClick = useCallback(() => {
        if (!onShareToChannel) {
            return;
        }
        onShareToChannel({
            artifactId,
            title: displayTitle,
            ...(channelId ? {channelId} : {}),
            height: frameHeight,
        });
    }, [artifactId, channelId, displayTitle, frameHeight, onShareToChannel]);

    const expandLabel = isFullscreen ?
        formatMessage({id: 'agent_harness.html_render.exit_fullscreen', defaultMessage: 'Exit fullscreen'}) :
        formatMessage({id: 'agent_harness.html_render.expand_fullscreen', defaultMessage: 'Expand fullscreen'});

    const exportLabel = formatMessage({
        id: 'agent_harness.html_render.export_html',
        defaultMessage: 'Export HTML',
    });

    const shareLabel = formatMessage({
        id: 'agent_harness.html_render.share_to_channel',
        defaultMessage: 'Share to channel',
    });

    return (
        <div
            className={classNames('HTMLRenderCard', className, {
                'HTMLRenderCard--fullscreen': isFullscreen,
            })}
            data-testid={`html-render-card-${artifactId}`}
            data-fullscreen={isFullscreen ? 'true' : 'false'}
        >
            <div className='HTMLRenderCard__header'>
                <div className='HTMLRenderCard__titleGroup'>
                    <span
                        className='HTMLRenderCard__icon'
                        aria-hidden='true'
                    >
                        <FileTextOutlineIcon size={16}/>
                    </span>
                    <span
                        className='HTMLRenderCard__title'
                        title={displayTitle}
                        data-testid={`html-render-title-${artifactId}`}
                    >
                        {displayTitle}
                    </span>
                </div>

                <div className='HTMLRenderCard__actions'>
                    {onShareToChannel && (
                        <button
                            type='button'
                            className='HTMLRenderCard__actionBtn'
                            onClick={handleShareClick}
                            aria-label={shareLabel}
                            title={shareLabel}
                            data-testid={`html-render-share-${artifactId}`}
                        >
                            <ShareVariantOutlineIcon size={14}/>
                            <span className='HTMLRenderCard__actionLabel'>
                                <FormattedMessage
                                    id='agent_harness.html_render.share'
                                    defaultMessage='Share'
                                />
                            </span>
                        </button>
                    )}

                    <a
                        className='HTMLRenderCard__actionBtn'
                        href={downloadHref}
                        download={true}
                        rel='noopener noreferrer'
                        aria-label={exportLabel}
                        title={exportLabel}
                        data-testid={`html-render-export-${artifactId}`}
                    >
                        <DownloadOutlineIcon size={14}/>
                        <span className='HTMLRenderCard__actionLabel'>
                            <FormattedMessage
                                id='agent_harness.html_render.export'
                                defaultMessage='Export HTML'
                            />
                        </span>
                    </a>

                    <button
                        type='button'
                        className='HTMLRenderCard__actionBtn HTMLRenderCard__actionBtn--iconOnly'
                        onClick={handleToggleFullscreen}
                        aria-label={expandLabel}
                        aria-pressed={isFullscreen}
                        title={expandLabel}
                        data-testid={`html-render-fullscreen-${artifactId}`}
                    >
                        {isFullscreen ? <ArrowCollapseIcon size={14}/> : <ArrowExpandIcon size={14}/>}
                    </button>
                </div>
            </div>

            <div
                className={classNames('HTMLRenderCard__body', {
                    'HTMLRenderCard__body--loading': !loaded,
                })}
                style={isFullscreen ? undefined : {height: `${frameHeight}px`}}
                data-testid={`html-render-body-${artifactId}`}
            >
                <iframe
                    className='HTMLRenderCard__iframe'
                    src={iframeSrc}
                    title={displayTitle}
                    sandbox=''
                    loading='lazy'
                    referrerPolicy='no-referrer'
                    onLoad={() => setLoaded(true)}
                    data-testid={`html-render-iframe-${artifactId}`}
                />
            </div>
        </div>
    );
};

export default HTMLRenderCard;
