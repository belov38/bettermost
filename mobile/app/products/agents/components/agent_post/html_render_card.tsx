// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {useIntl} from 'react-intl';
import {ActivityIndicator, Modal, Pressable, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import WebView from 'react-native-webview';

import {fetchHarnessArtifactHtml} from '@agents/actions/remote/harness';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentHtmlArtifact} from '@agents/types';

export type HTMLRenderCardProps = {
    artifact: AgentHtmlArtifact;
};

function isDarkThemeColor(hex: string): boolean {
    const clean = (hex || '').replace('#', '').trim();
    if (clean.length !== 6) {
        return false;
    }
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
        return false;
    }
    const luminance = ((0.299 * r) + (0.587 * g) + (0.114 * b)) / 255;
    return luminance < 0.5;
}

const SANDBOX_CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; connect-src \'none\'; form-action \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\';">';
const NON_ARTIFACT_SHELL_RE = /<script\b|<form\b/i;

const REQUIRED_CSP_DIRECTIVES: Record<string, string> = {
    'default-src': "'none'",
    'style-src': "'unsafe-inline'",
    'img-src': 'data:',
    'font-src': 'data:',
    'form-action': "'none'",
    'base-uri': "'none'",
};

const OPTIONAL_STRICT_CSP_DIRECTIVES: Record<string, string> = {
    'script-src': "'none'",
    'connect-src': "'none'",
    'frame-src': "'none'",
    'object-src': "'none'",
};

function decodeHtmlAttrEntities(value: string): string {
    return value.
        replace(/&#39;|&#x27;|&apos;/gi, "'").
        replace(/&#34;|&#x22;|&quot;/gi, '"').
        replace(/&amp;/gi, '&');
}

function skipAsciiWhitespace(input: string, start: number): number {
    let i = start;
    while (i < input.length) {
        const ch = input[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
            i += 1;
        } else {
            break;
        }
    }
    return i;
}

type ScannedStartTag = {
    tagName: string;
    attrs: Map<string, string>;
    endIdx: number;
};

function scanHtmlStartTag(input: string, start: number): ScannedStartTag | null {
    let i = skipAsciiWhitespace(input, start);
    if (i >= input.length || input[i] !== '<') {
        return null;
    }
    i += 1;
    const nameStart = i;
    while (i < input.length && (/[a-zA-Z0-9-]/).test(input[i])) {
        i += 1;
    }
    if (i === nameStart || !(/[a-zA-Z]/).test(input[nameStart])) {
        return null;
    }
    const tagName = input.slice(nameStart, i).toLowerCase();
    if (i < input.length && input[i] !== '>' && input[i] !== '/' && !(/\s/).test(input[i])) {
        return null;
    }

    const attrs = new Map<string, string>();
    while (i < input.length) {
        i = skipAsciiWhitespace(input, i);
        if (i >= input.length) {
            return null;
        }
        if (input[i] === '>') {
            return {tagName, attrs, endIdx: i + 1};
        }
        if (input[i] === '/' && input[i + 1] === '>') {
            return {tagName, attrs, endIdx: i + 2};
        }

        const attrStart = i;
        while (i < input.length && !(/[\s=/>"'<]/).test(input[i])) {
            i += 1;
        }
        if (i === attrStart) {
            return null;
        }
        const attrName = input.slice(attrStart, i).toLowerCase();
        i = skipAsciiWhitespace(input, i);

        let attrVal = '';
        if (i < input.length && input[i] === '=') {
            i = skipAsciiWhitespace(input, i + 1);
            if (i >= input.length) {
                return null;
            }
            const quote = input[i];
            if (quote === '"' || quote === "'") {
                i += 1;
                const valStart = i;
                while (i < input.length && input[i] !== quote) {
                    i += 1;
                }
                if (i >= input.length) {
                    return null;
                }
                attrVal = decodeHtmlAttrEntities(input.slice(valStart, i));
                i += 1;
            } else {
                const valStart = i;
                while (i < input.length && !(/[\s>"'<]/).test(input[i])) {
                    i += 1;
                }
                if (i === valStart) {
                    return null;
                }
                attrVal = decodeHtmlAttrEntities(input.slice(valStart, i));
            }
        }

        if (!attrs.has(attrName)) {
            attrs.set(attrName, attrVal);
        }
    }
    return null;
}

function isStrictArtifactCspPolicy(policy: string): boolean {
    const directives = new Map<string, string[]>();
    for (const rawPart of policy.split(';')) {
        const trimmed = rawPart.trim();
        if (!trimmed) {
            continue;
        }
        const tokens = trimmed.toLowerCase().split(/\s+/);
        const name = tokens[0];
        const sources = tokens.slice(1);
        if (!name || sources.length === 0) {
            return false;
        }

        // Duplicate directives or unexpected directives are rejected
        if (directives.has(name)) {
            return false;
        }
        const expected = REQUIRED_CSP_DIRECTIVES[name] ?? OPTIONAL_STRICT_CSP_DIRECTIVES[name];
        if (!expected) {
            return false;
        }
        if (sources.length !== 1 || sources[0] !== expected) {
            return false;
        }
        directives.set(name, sources);
    }

    for (const requiredName of Object.keys(REQUIRED_CSP_DIRECTIVES)) {
        if (!directives.has(requiredName)) {
            return false;
        }
    }
    return true;
}

const ALLOWED_WEBVIEW_URL_RE = /^about:(?:blank|srcdoc)(?:#[a-zA-Z0-9_.-]*)?$/i;

export function isAllowedWebViewUrl(url: string): boolean {
    if (!url) {
        return false;
    }
    return ALLOWED_WEBVIEW_URL_RE.test(url.trim());
}

const DOCTYPE_PREFIX_RE = /^<!doctype\s+html\s*>/i;

function verifyAndLocateServerArtifactHead(rawHtml: string): {headContentStart: number} | null {
    if (!rawHtml || !rawHtml.trim()) {
        return null;
    }
    if (NON_ARTIFACT_SHELL_RE.test(rawHtml)) {
        return null;
    }
    let cursor = skipAsciiWhitespace(rawHtml, 0);
    const doctypeMatch = DOCTYPE_PREFIX_RE.exec(rawHtml.slice(cursor));
    if (doctypeMatch) {
        cursor += doctypeMatch[0].length;
    }

    const htmlTag = scanHtmlStartTag(rawHtml, cursor);
    if (!htmlTag || htmlTag.tagName !== 'html') {
        return null;
    }

    const headTag = scanHtmlStartTag(rawHtml, htmlTag.endIdx);
    if (!headTag || headTag.tagName !== 'head') {
        return null;
    }

    // Server always inserts <meta charset> and <meta http-equiv="Content-Security-Policy">
    // as immediate leading children of <head> before any author markup. Quote-aware
    // scanning with exact tag names makes comments, <template>, custom elements, and
    // quoted `>` characters unambiguous.
    let metaCursor = headTag.endIdx;
    while (metaCursor < rawHtml.length) {
        const metaTag = scanHtmlStartTag(rawHtml, metaCursor);
        if (!metaTag || metaTag.tagName !== 'meta') {
            break;
        }
        const httpEquiv = metaTag.attrs.get('http-equiv');
        if (httpEquiv && httpEquiv.toLowerCase() === 'content-security-policy') {
            const content = metaTag.attrs.get('content');
            if (content && isStrictArtifactCspPolicy(content)) {
                return {headContentStart: headTag.endIdx};
            }
        }
        metaCursor = metaTag.endIdx;
    }
    return null;
}

export function isVerifiedServerArtifactHtml(rawHtml: string): boolean {
    return verifyAndLocateServerArtifactHead(rawHtml) !== null;
}

export function injectLocalSandboxCsp(rawHtml: string): string {
    const verified = verifyAndLocateServerArtifactHead(rawHtml);
    if (verified) {
        return `${rawHtml.slice(0, verified.headContentStart)}${SANDBOX_CSP_META}${rawHtml.slice(verified.headContentStart)}`;
    }
    return `<!doctype html><html><head>${SANDBOX_CSP_META}</head><body></body></html>`;
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    card: {
        width: '100%',
        marginBottom: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: theme.centerChannelBg,
        overflow: 'hidden',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.1),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 8,
    },
    titleRow: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    title: {
        flex: 1,
        color: theme.centerChannelColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    iconBtn: {
        padding: 6,
        borderRadius: 6,
    },
    webContainer: {
        width: '100%',
        backgroundColor: theme.centerChannelBg,
    },
    webview: {
        flex: 1,
        width: '100%',
        backgroundColor: 'transparent',
    },
    stateBox: {
        minHeight: 140,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        gap: 8,
    },
    stateText: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        textAlign: 'center',
        ...typography('Body', 75),
    },
    retryBtn: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.buttonBg, 0.14),
    },
    retryBtnText: {
        color: theme.buttonBg,
        ...typography('Body', 75, 'SemiBold'),
    },
    modalContainer: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
    },
    modalHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: 1,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.12),
        backgroundColor: theme.sidebarBg,
    },
    modalTitle: {
        flex: 1,
        color: theme.sidebarText,
        marginRight: 12,
        ...typography('Heading', 200),
    },
    modalCloseBtn: {
        padding: 6,
    },
}));

const HTMLRenderCard: React.FC<HTMLRenderCardProps> = ({artifact}) => {
    const intl = useIntl();
    const title = artifact.title || intl.formatMessage({
        id: 'agents.html_render.untitled',
        defaultMessage: 'Interactive view',
    });
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const insets = useSafeAreaInsets();
    const styles = getStyleSheet(theme);

    const themeMode: 'light' | 'dark' = useMemo(
        () => (isDarkThemeColor(theme.centerChannelBg) ? 'dark' : 'light'),
        [theme.centerChannelBg],
    );

    const [html, setHtml] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const inlineHeight = artifact.height ?? 320;
    const [fullscreenOpen, setFullscreenOpen] = useState(false);
    const requestGenRef = useRef(0);

    const loadArtifact = useCallback(async () => {
        const gen = ++requestGenRef.current;
        setLoading(true);
        setError(null);
        const res = await fetchHarnessArtifactHtml(serverUrl, artifact.id, themeMode);
        if (gen !== requestGenRef.current) {
            return;
        }
        if (res.error || !res.data || !isVerifiedServerArtifactHtml(res.data)) {
            setError(res.error || intl.formatMessage({
                id: 'agents.html_render.load_error',
                defaultMessage: 'Unable to load interactive view.',
            }));
            setHtml(null);
        } else {
            setHtml(injectLocalSandboxCsp(res.data));
        }
        setLoading(false);
    }, [artifact.id, intl, serverUrl, themeMode]);

    useEffect(() => {
        loadArtifact();
    }, [loadArtifact]);

    const handleShouldStartLoad = useCallback((req: {url: string}) => {
        return isAllowedWebViewUrl(req.url);
    }, []);

    let bodyContent: React.ReactNode;
    if (loading) {
        bodyContent = (
            <View
                style={styles.stateBox}
                testID={`agents.html_render.loading.${artifact.id}`}
            >
                <ActivityIndicator color={theme.buttonBg}/>
                <FormattedText
                    id='agents.html_render.loading'
                    defaultMessage='Loading interactive view…'
                    style={styles.stateText}
                />
            </View>
        );
    } else if (error || !html) {
        bodyContent = (
            <View
                style={styles.stateBox}
                testID={`agents.html_render.error.${artifact.id}`}
            >
                <CompassIcon
                    name='alert-circle-outline'
                    size={22}
                    color={theme.errorTextColor}
                />
                <Text style={styles.stateText}>{error}</Text>
                <Pressable
                    onPress={loadArtifact}
                    style={({pressed}) => [styles.retryBtn, pressed && {opacity: 0.7}]}
                    testID={`agents.html_render.retry.${artifact.id}`}
                >
                    <FormattedText
                        id='agents.html_render.retry'
                        defaultMessage='Retry'
                        style={styles.retryBtnText}
                    />
                </Pressable>
            </View>
        );
    } else {
        bodyContent = (
            <View style={[styles.webContainer, {height: inlineHeight}]}>
                <WebView
                    source={{html}}
                    style={styles.webview}
                    originWhitelist={['*']}
                    javaScriptEnabled={false}
                    javaScriptCanOpenWindowsAutomatically={false}
                    domStorageEnabled={false}
                    allowFileAccess={false}
                    allowFileAccessFromFileURLs={false}
                    allowUniversalAccessFromFileURLs={false}
                    mixedContentMode='never'
                    setSupportMultipleWindows={false}
                    onShouldStartLoadWithRequest={handleShouldStartLoad}
                    nestedScrollEnabled={true}
                    testID={`agents.html_render.webview.${artifact.id}`}
                />
            </View>
        );
    }

    return (
        <View
            style={styles.card}
            testID={`agents.html_render.card.${artifact.id}`}
        >
            <View style={styles.header}>
                <View style={styles.titleRow}>
                    <CompassIcon
                        name='code-tags'
                        size={16}
                        color={theme.buttonBg}
                    />
                    <Text
                        style={styles.title}
                        numberOfLines={2}
                        testID={`agents.html_render.title.${artifact.id}`}
                    >
                        {title}
                    </Text>
                </View>
                <View style={styles.headerActions}>
                    <Pressable
                        onPress={loadArtifact}
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage({
                            id: 'agents.html_render.reload',
                            defaultMessage: 'Reload view',
                        })}
                        style={({pressed}) => [styles.iconBtn, pressed && {opacity: 0.65}]}
                        testID={`agents.html_render.reload.${artifact.id}`}
                    >
                        <CompassIcon
                            name='refresh'
                            size={16}
                            color={changeOpacity(theme.centerChannelColor, 0.72)}
                        />
                    </Pressable>
                    <Pressable
                        disabled={!html}
                        onPress={() => setFullscreenOpen(true)}
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage({
                            id: 'agents.html_render.expand',
                            defaultMessage: 'Expand view',
                        })}
                        style={({pressed}) => [styles.iconBtn, !html && {opacity: 0.4}, pressed && {opacity: 0.65}]}
                        testID={`agents.html_render.expand.${artifact.id}`}
                    >
                        <CompassIcon
                            name='arrow-expand'
                            size={16}
                            color={changeOpacity(theme.centerChannelColor, 0.72)}
                        />
                    </Pressable>
                </View>
            </View>

            {bodyContent}

            <Modal
                visible={fullscreenOpen}
                animationType='slide'
                presentationStyle='fullScreen'
                onRequestClose={() => setFullscreenOpen(false)}
            >
                <View style={styles.modalContainer}>
                    <View style={[styles.modalHeader, {paddingTop: Math.max(insets.top, 12)}]}>
                        <Text
                            style={styles.modalTitle}
                            numberOfLines={2}
                        >
                            {title}
                        </Text>
                        <Pressable
                            onPress={() => setFullscreenOpen(false)}
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage({
                                id: 'agents.html_render.close',
                                defaultMessage: 'Close',
                            })}
                            style={({pressed}) => [styles.modalCloseBtn, pressed && {opacity: 0.65}]}
                            testID={`agents.html_render.modal_close.${artifact.id}`}
                        >
                            <CompassIcon
                                name='close'
                                size={22}
                                color={theme.sidebarText}
                            />
                        </Pressable>
                    </View>
                    {Boolean(html) && (
                        <WebView
                            source={{html: html!}}
                            style={styles.webview}
                            originWhitelist={['*']}
                            javaScriptEnabled={false}
                            javaScriptCanOpenWindowsAutomatically={false}
                            domStorageEnabled={false}
                            allowFileAccess={false}
                            allowFileAccessFromFileURLs={false}
                            allowUniversalAccessFromFileURLs={false}
                            mixedContentMode='never'
                            setSupportMultipleWindows={false}
                            onShouldStartLoadWithRequest={handleShouldStartLoad}
                            testID={`agents.html_render.modal_webview.${artifact.id}`}
                        />
                    )}
                </View>
            </Modal>
        </View>
    );
};

export default HTMLRenderCard;
