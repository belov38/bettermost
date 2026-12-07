// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {
    HTML_RENDER_DEFAULT_HEIGHT,
    HTML_RENDER_MAX_HEIGHT,
    HTML_RENDER_MIN_HEIGHT,
    HTMLRenderCard,
    clampHTMLRenderHeight,
    extractHTMLArtifactsFromText,
    extractHTMLArtifactsFromToolCalls,
    mergeHTMLArtifacts,
    resolveThemeAppearance,
} from 'components/agent_harness/deliverables/html_render_card';

import {act, fireEvent, renderWithContext, screen, userEvent} from 'tests/react_testing_utils';

describe('components/agent_harness/deliverables/HTMLRenderCard', () => {
    test('renders strictly sandboxed iframe (empty sandbox), export link, fullscreen toggle, and share callback', async () => {
        const onShare = jest.fn();

        renderWithContext(
            <HTMLRenderCard
                artifactId='art_kpi_01'
                title='Q3 Executive KPI Dashboard'
                channelId='chan_exec'
                themeOverride='light'
                onShareToChannel={onShare}
            />,
        );

        expect(screen.getByTestId('html-render-title-art_kpi_01')).toHaveTextContent('Q3 Executive KPI Dashboard');

        const iframe = screen.getByTestId('html-render-iframe-art_kpi_01') as HTMLIFrameElement;
        expect(iframe).toHaveAttribute('sandbox', '');
        expect(iframe.getAttribute('sandbox')).toBe('');
        expect(iframe.getAttribute('sandbox')).not.toContain('allow-scripts');
        expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
        expect(iframe).toHaveAttribute('src', '/api/v4/harness/artifacts/art_kpi_01?theme=light');
        expect(iframe).toHaveAttribute('title', 'Q3 Executive KPI Dashboard');

        const exportLink = screen.getByTestId('html-render-export-art_kpi_01');
        expect(exportLink).toHaveAttribute('href', '/api/v4/harness/artifacts/art_kpi_01?theme=light&download=1');
        expect(exportLink).toHaveAttribute('download');

        // Default bounded height (480px)
        expect(HTML_RENDER_DEFAULT_HEIGHT).toBe(480);
        expect(HTML_RENDER_MIN_HEIGHT).toBe(240);
        expect(HTML_RENDER_MAX_HEIGHT).toBe(900);
        expect(screen.getByTestId('html-render-body-art_kpi_01')).toHaveStyle({
            height: `${HTML_RENDER_DEFAULT_HEIGHT}px`,
        });

        // Share callback fires with structured artifact reference
        await userEvent.click(screen.getByTestId('html-render-share-art_kpi_01'));
        expect(onShare).toHaveBeenCalledTimes(1);
        expect(onShare).toHaveBeenCalledWith({
            artifactId: 'art_kpi_01',
            title: 'Q3 Executive KPI Dashboard',
            channelId: 'chan_exec',
            height: HTML_RENDER_DEFAULT_HEIGHT,
        });

        // Fullscreen toggle updates card state and Escape exits fullscreen
        const card = screen.getByTestId('html-render-card-art_kpi_01');
        expect(card).toHaveAttribute('data-fullscreen', 'false');
        await userEvent.click(screen.getByTestId('html-render-fullscreen-art_kpi_01'));
        expect(card).toHaveAttribute('data-fullscreen', 'true');
        fireEvent.keyDown(window, {key: 'Escape'});
        expect(card).toHaveAttribute('data-fullscreen', 'false');
    });

    test('clamps initialHeight to 240..900px and ignores postMessage resize attempts', () => {
        const {rerender} = renderWithContext(
            <HTMLRenderCard
                artifactId='art_chart_99'
                title='Pipeline Forecast'
                initialHeight={540}
                themeOverride='dark'
            />,
        );

        const iframe = screen.getByTestId('html-render-iframe-art_chart_99') as HTMLIFrameElement;
        expect(iframe).toHaveAttribute('sandbox', '');
        expect(iframe).toHaveAttribute('src', '/api/v4/harness/artifacts/art_chart_99?theme=dark');
        const body = screen.getByTestId('html-render-body-art_chart_99');
        expect(body).toHaveStyle({height: '540px'});

        // Any postMessage resize event MUST be ignored since JS inside sandbox is disabled
        act(() => {
            window.dispatchEvent(new MessageEvent('message', {
                data: {type: 'bm-html-height', artifactId: 'art_chart_99', height: 800},
            }));
        });
        expect(body).toHaveStyle({height: '540px'});

        // Oversized initialHeight is clamped to 900px
        rerender(
            <HTMLRenderCard
                artifactId='art_chart_99'
                title='Pipeline Forecast'
                initialHeight={2500}
                themeOverride='dark'
            />,
        );
        expect(body).toHaveStyle({height: `${HTML_RENDER_MAX_HEIGHT}px`});

        // Tiny initialHeight is clamped to 240px
        rerender(
            <HTMLRenderCard
                artifactId='art_chart_99'
                title='Pipeline Forecast'
                initialHeight={40}
                themeOverride='dark'
            />,
        );
        expect(body).toHaveStyle({height: `${HTML_RENDER_MIN_HEIGHT}px`});
    });

    test('omits share button when onShareToChannel is not provided and detects dark theme from Redux', () => {
        renderWithContext(
            <HTMLRenderCard
                artifactId='art_dark_1'
                title='Dark Mode Brief'
            />,
            {
                entities: {
                    preferences: {
                        myPreferences: {
                            'theme--': {
                                category: 'theme',
                                name: '',
                                value: JSON.stringify({centerChannelBg: '#161922'}),
                            },
                        },
                    },
                },
            },
        );

        expect(screen.queryByTestId('html-render-share-art_dark_1')).not.toBeInTheDocument();
        expect(screen.getByTestId('html-render-iframe-art_dark_1')).toHaveAttribute(
            'src',
            '/api/v4/harness/artifacts/art_dark_1?theme=dark',
        );
    });

    test('extractHTMLArtifactsFromText extracts valid markers, strips fences, deduplicates, and ignores malformed JSON', () => {
        const raw = [
            'Here is your Q3 summary:',
            '',
            '```bettermost-html-artifact',
            '{"artifact_id":"art_1","title":"Q3 Revenue Table","height":520}',
            '```',
            '',
            '```bettermost-html-artifact',
            '{"artifact_id":"art_1","title":"Duplicate Ignored"}',
            '```',
            '',
            '```bettermost-html-artifact',
            '{not valid json}',
            '```',
            '',
            '```bettermost-html-artifact',
            '{"artifactId":"art_2","title":"Launch Checklist","channel_id":"ch_mkt"}',
            '```',
            '',
            'Let me know if you want changes.',
        ].join('\n');

        const result = extractHTMLArtifactsFromText(raw);
        expect(result.artifacts).toEqual([
            {artifactId: 'art_1', title: 'Q3 Revenue Table', height: 520},
            {artifactId: 'art_2', title: 'Launch Checklist', channelId: 'ch_mkt'},
        ]);
        expect(result.cleanedText).toContain('Here is your Q3 summary:');
        expect(result.cleanedText).toContain('Let me know if you want changes.');
        expect(result.cleanedText).not.toContain('"artifact_id":"art_1"');
        expect(result.cleanedText).not.toContain('"artifactId":"art_2"');

        // Malformed fence stays intact so nothing is silently lost
        expect(result.cleanedText).toContain('{not valid json}');
    });

    test('helper utilities clamp heights and resolve theme luminance', () => {
        expect(clampHTMLRenderHeight(50)).toBe(240);
        expect(clampHTMLRenderHeight(450.6)).toBe(451);
        expect(clampHTMLRenderHeight(4000)).toBe(900);
        expect(clampHTMLRenderHeight(Number.NaN)).toBe(HTML_RENDER_DEFAULT_HEIGHT);

        expect(resolveThemeAppearance('#ffffff')).toBe('light');
        expect(resolveThemeAppearance('#1e1e2e')).toBe('dark');
        expect(resolveThemeAppearance('#000')).toBe('dark');
        expect(resolveThemeAppearance(undefined)).toBe('light');
    });

    test('extractHTMLArtifactsFromToolCalls auto-detects html_render outputs across providers and deduplicates with text markers', () => {
        const fromTools = extractHTMLArtifactsFromToolCalls([
            {
                id: 'tc1',
                name: 'mcp__bettermost__html_render',
                description: 'Publish widget',
                status: 2,
                result: JSON.stringify({
                    content: [{type: 'text', text: JSON.stringify({artifact_id: 'art_auto_1', title: 'Sales KPI', height: 620})}],
                }),
            },
            {
                id: 'tc2',
                name: 'bettermost.html_render',
                description: 'Publish roadmap',
                status: 2,
                result: JSON.stringify({artifact_id: 'art_auto_2', title: 'Roadmap', height: 500}),
            },
            {
                id: 'tc3',
                name: 'mcp__bettermost__html_preview',
                description: 'Preview only',
                status: 2,
                result: JSON.stringify({artifact_id: 'should_ignore_preview'}),
            },
        ]);
        expect(fromTools).toEqual([
            {artifactId: 'art_auto_1', title: 'Sales KPI', height: 620},
            {artifactId: 'art_auto_2', title: 'Roadmap', height: 500},
        ]);

        const merged = mergeHTMLArtifacts(fromTools, [
            {artifactId: 'art_auto_1', title: 'Sales KPI', height: 620},
            {artifactId: 'art_text_only', title: 'Extra', height: 480},
        ]);
        expect(merged.map((a) => a.artifactId)).toEqual(['art_auto_1', 'art_auto_2', 'art_text_only']);
    });
});
