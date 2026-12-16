// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import * as harnessActions from '@agents/actions/remote/harness';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import {extractHtmlArtifacts, stripHtmlArtifactFences} from './html_artifact_parser';
import HTMLRenderCard, {injectLocalSandboxCsp, isAllowedWebViewUrl, isVerifiedServerArtifactHtml} from './html_render_card';

jest.mock('@context/server', () => ({
    useServerUrl: () => 'https://example.bettermost.test',
}));

// Exact server-serialized CSP attribute format from golang.org/x/net/html (escapes apostrophes as &#39;)
const VALID_SERVER_ARTIFACT_HTML = '<!DOCTYPE html><html lang="en" data-theme="light"><head data-theme="light"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"><title>Dashboard</title></head><body><h1>Dashboard</h1></body></html>';

describe('agents/components/agent_post/html_render_card', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('extractHtmlArtifacts gates on canonical tool name, decodes MCP envelopes, and ignores spoofed display titles', () => {
        const message = [
            'Here is the Q3 dashboard:',
            '```bettermost-html-artifact',
            '{"artifact_id":"art_12345678","title":"Q3 Spend Dashboard","height":340}',
            '```',
            'Summary follows.',
        ].join('\n');

        const {cleanedMessage, artifacts} = extractHtmlArtifacts({
            message,
            turnItems: [
                {
                    id: 'item_spoof',
                    run_id: 'run_1',
                    ordinal: 1,
                    kind: 'tool_call',
                    title: 'html_render',
                    status: 'completed',
                    payload: {
                        tool_name: 'read_file',
                        result: JSON.stringify({artifact_id: 'art_spoofed1'}),
                    },
                    create_at: 1000,
                    update_at: 1000,
                },
            ],
            toolCallsProp: JSON.stringify([
                {
                    id: 'call_outer_99999999',
                    name: 'shell_exec',
                    arguments: JSON.stringify({command: 'ls'}),
                    result: JSON.stringify({id: 'not_an_artifact_123', title: 'Ordinary Shell Output'}),
                },
                {
                    id: 'call_outer_11111111',
                    name: 'mcp__cowork__html_render',
                    arguments: JSON.stringify({title: 'Q3 Spend Dashboard'}),
                    result: JSON.stringify({
                        content: [{type: 'text', text: JSON.stringify({artifact_id: 'art_12345678'})}],
                    }),
                },
                {
                    id: 'call_outer_22222222',
                    name: 'html_render',
                    arguments: {title: 'Pricing Simulator', height: 400},
                    result: {artifact_id: 'art_87654321'},
                },
                {
                    id: 'call_outer_33333333',
                    name: 'html_render',
                    arguments: {title: 'Failed Call Without Artifact'},
                    result: {error: 'render failed'},
                },
            ]),
        });

        expect(cleanedMessage).toBe('Here is the Q3 dashboard:\n\nSummary follows.');
        expect(artifacts).toEqual([
            {id: 'art_12345678', title: 'Q3 Spend Dashboard', description: undefined, height: undefined},
            {id: 'art_87654321', title: 'Pricing Simulator', description: undefined, height: 400},
        ]);
    });

    test('stripHtmlArtifactFences preserves ordinary Markdown indentation and blank lines when no fence is present', () => {
        const indentedMarkdown = '    const x = 1;\n\n\n    return x;\n';
        const untouched = stripHtmlArtifactFences(indentedMarkdown);
        expect(untouched.artifacts).toEqual([]);
        expect(untouched.cleanedText).toBe(indentedMarkdown);

        const badId = stripHtmlArtifactFences('```bettermost-html-artifact\n{"artifact_id":"../bad"}\n```\nHello');
        expect(badId.artifacts).toEqual([]);
        expect(badId.cleanedText).toBe('Hello');
    });

    test('WebView navigation guard allows only about:blank/srcdoc (with optional #fragment) and denies empty, external, and scheme URLs', () => {
        expect(isAllowedWebViewUrl('about:blank')).toBe(true);
        expect(isAllowedWebViewUrl('about:blank#section-2')).toBe(true);
        expect(isAllowedWebViewUrl('about:srcdoc')).toBe(true);
        expect(isAllowedWebViewUrl('about:srcdoc#tab-1')).toBe(true);
        expect(isAllowedWebViewUrl('about:blank#section/2')).toBe(false);
        expect(isAllowedWebViewUrl('about:blank?q=1')).toBe(false);
        expect(isAllowedWebViewUrl('')).toBe(false);
        expect(isAllowedWebViewUrl('https://evil.example.com/steal')).toBe(false);
        expect(isAllowedWebViewUrl('https://evil.example.com/#section')).toBe(false);
        expect(isAllowedWebViewUrl('http://localhost:8065')).toBe(false);
        expect(isAllowedWebViewUrl('tel:+15551234567')).toBe(false);
        expect(isAllowedWebViewUrl(['javascript', 'alert(1)'].join(':'))).toBe(false);
    });

    test('injectLocalSandboxCsp inserts script-free CSP after <head ...> attributes and verifies server artifact wrapper', () => {
        const secured = injectLocalSandboxCsp(VALID_SERVER_ARTIFACT_HTML);
        expect(secured).toContain('<head data-theme="light"><meta http-equiv="Content-Security-Policy"');
        expect(secured).toContain("script-src 'none'");
        expect(secured).not.toContain("script-src 'unsafe-inline'");

        expect(isVerifiedServerArtifactHtml(VALID_SERVER_ARTIFACT_HTML)).toBe(true);
        expect(isVerifiedServerArtifactHtml('<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"><title>Widget</title></head><body><div id="root"><h1>KPI</h1></div></body></html>')).toBe(true);
        expect(isVerifiedServerArtifactHtml('<!doctype html><html><head><title>Bettermost</title></head><body><div id="root"></div><script src="/static/main.js"></script></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><body><form><input type="password"/></form></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><body><h1>Unsigned page</h1></body></html>')).toBe(false);

        // Rejects widened directive sources, spoofed data-content attributes, and commented-out or body-only meta tags
        expect(isVerifiedServerArtifactHtml('<html><head><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39; https://evil.test; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><meta http-equiv="Content-Security-Policy" data-content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;unsafe-inline&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><!-- <meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"> --></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><template><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></template></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><template></span><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></template></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head-custom><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head-custom><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><meta-custom http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head data-x="><meta http-equiv=\'Content-Security-Policy\' content=\'default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;\'>"></head><body></body></html>')).toBe(false);
        expect(isVerifiedServerArtifactHtml('<html><head><meta http-equiv=" Content-Security-Policy " content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head><body></body></html>')).toBe(false);

        const quotedGtHeadHtml = '<!DOCTYPE html><html><head data-label="a>b"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></head><body></body></html>';
        expect(isVerifiedServerArtifactHtml(quotedGtHeadHtml)).toBe(true);
        const injectedQuotedGt = injectLocalSandboxCsp(quotedGtHeadHtml);
        expect(injectedQuotedGt).toContain('<head data-label="a>b"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\';');
        expect(injectedQuotedGt.indexOf("script-src 'none'")).toBeLessThan(injectedQuotedGt.indexOf('default-src &#39;none&#39;'));
        expect(isVerifiedServerArtifactHtml('<html><head><title>App</title></head><body><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; font-src data:; form-action &#39;none&#39;; base-uri &#39;none&#39;"></body></html>')).toBe(false);
    });

    it('should display a localized fallback when the artifact has no title', async () => {
        jest.spyOn(harnessActions, 'fetchHarnessArtifactHtml').mockResolvedValue({data: VALID_SERVER_ARTIFACT_HTML});
        const {artifacts} = stripHtmlArtifactFences('```bettermost-html-artifact\n{"artifact_id":"art_12345678"}\n```');
        const {getByTestId} = renderWithIntlAndTheme(<HTMLRenderCard artifact={artifacts[0]}/>, {locale: 'ru'});

        await waitFor(() => expect(getByTestId('agents.html_render.webview.art_12345678')).toBeTruthy());
        expect(getByTestId('agents.html_render.title.art_12345678')).toHaveTextContent('Интерактивный результат');
    });

    test('HTMLRenderCard loads verified server HTML with script-free sandbox + strict guard and opens fullscreen modal', async () => {
        const fetchSpy = jest.spyOn(harnessActions, 'fetchHarnessArtifactHtml').mockResolvedValue({
            data: VALID_SERVER_ARTIFACT_HTML,
        });

        const {getByTestId, queryByTestId} = renderWithIntlAndTheme(
            <HTMLRenderCard artifact={{id: 'art_12345678', title: 'Q3 Spend Dashboard', height: 300}}/>,
        );

        await waitFor(() => {
            expect(fetchSpy).toHaveBeenCalledWith('https://example.bettermost.test', 'art_12345678', 'light');
            expect(getByTestId('agents.html_render.webview.art_12345678')).toBeTruthy();
        });

        const webview = getByTestId('agents.html_render.webview.art_12345678');
        expect(webview.props.originWhitelist).toEqual(['*']);
        expect(webview.props.javaScriptEnabled).toBe(false);
        expect(webview.props.onShouldStartLoadWithRequest({url: 'about:blank'})).toBe(true);
        expect(webview.props.onShouldStartLoadWithRequest({url: ''})).toBe(false);
        expect(webview.props.onShouldStartLoadWithRequest({url: 'https://evil.test'})).toBe(false);
        expect(webview.props.onShouldStartLoadWithRequest({url: 'tel:12345'})).toBe(false);
        expect(webview.props.source.html).toContain("script-src 'none'");

        expect(getByTestId('agents.html_render.title.art_12345678').props.children).toBe('Q3 Spend Dashboard');
        expect(queryByTestId('agents.html_render.modal_webview.art_12345678')).toBeNull();

        fireEvent.press(getByTestId('agents.html_render.expand.art_12345678'));
        const modalWebview = getByTestId('agents.html_render.modal_webview.art_12345678');
        expect(modalWebview.props.originWhitelist).toEqual(['*']);
        expect(modalWebview.props.javaScriptEnabled).toBe(false);
        expect(modalWebview.props.onShouldStartLoadWithRequest({url: 'https://evil.test'})).toBe(false);

        fireEvent.press(getByTestId('agents.html_render.modal_close.art_12345678'));
        expect(queryByTestId('agents.html_render.modal_webview.art_12345678')).toBeNull();
    });

    test('HTMLRenderCard rejects SPA shell HTML and supports retry', async () => {
        const fetchSpy = jest.spyOn(harnessActions, 'fetchHarnessArtifactHtml').
            mockResolvedValueOnce({data: '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>'}).
            mockResolvedValueOnce({data: VALID_SERVER_ARTIFACT_HTML});

        const {getByTestId} = renderWithIntlAndTheme(
            <HTMLRenderCard artifact={{id: 'art_retry001', title: 'KPI Widget'}}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agents.html_render.error.art_retry001')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agents.html_render.retry.art_retry001'));

        await waitFor(() => {
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(getByTestId('agents.html_render.webview.art_retry001')).toBeTruthy();
        });
    });
});
