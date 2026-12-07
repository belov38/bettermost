// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {fireEvent, renderWithContext, screen, userEvent} from 'tests/react_testing_utils';

import HighlightCite, {AGENT_CITE_EVENT_NAME, type AgentCiteEventDetail} from './highlight_cite';

describe('components/agent_harness/agent_post/HighlightCite', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('shows floating Quote & reply button on inside selection, dispatches bettermost:agent-cite, and clears selection', async () => {
        renderWithContext(
            <HighlightCite postId='post_cite_1'>
                <p data-testid='assistant-paragraph'>{'Revenue grew 24% quarter over quarter.'}</p>
            </HighlightCite>,
        );

        const paragraph = screen.getByTestId('assistant-paragraph');
        const textNode = paragraph.firstChild!;
        const removeAllRanges = jest.fn();

        const mockRange = {
            commonAncestorContainer: textNode,
            getBoundingClientRect: () => ({
                top: 80,
                bottom: 100,
                left: 40,
                right: 200,
                width: 160,
                height: 20,
                x: 40,
                y: 80,
                toJSON: () => ({}),
            }),
        } as unknown as Range;

        jest.spyOn(window, 'getSelection').mockReturnValue({
            isCollapsed: false,
            rangeCount: 1,
            anchorNode: textNode,
            focusNode: textNode,
            toString: () => 'Revenue grew 24%',
            getRangeAt: () => mockRange,
            removeAllRanges,
        } as unknown as Selection);

        fireEvent.mouseUp(paragraph);

        const citeBtn = screen.getByTestId('highlight-cite-button-post_cite_1');
        expect(citeBtn).toHaveTextContent('Quote & reply');

        const received: AgentCiteEventDetail[] = [];
        const listener = (evt: Event) => {
            received.push((evt as CustomEvent<AgentCiteEventDetail>).detail);
        };
        window.addEventListener(AGENT_CITE_EVENT_NAME, listener);

        await userEvent.click(citeBtn);

        window.removeEventListener(AGENT_CITE_EVENT_NAME, listener);

        expect(received).toEqual([
            {quote: 'Revenue grew 24%', sourceId: 'post_cite_1'},
        ]);
        expect(removeAllRanges).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('highlight-cite-button-post_cite_1')).not.toBeInTheDocument();
    });

    test('does not show button when selection is outside the post body or disabled', () => {
        renderWithContext(
            <div>
                <p data-testid='outside-text'>{'Outside message text'}</p>
                <HighlightCite postId='post_cite_2'>
                    <p data-testid='inside-text'>{'Inside assistant text'}</p>
                </HighlightCite>
            </div>,
        );

        const outsideNode = screen.getByTestId('outside-text').firstChild!;
        const mockRange = {
            commonAncestorContainer: outsideNode,
            getBoundingClientRect: () => ({top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({})}),
        } as unknown as Range;

        jest.spyOn(window, 'getSelection').mockReturnValue({
            isCollapsed: false,
            rangeCount: 1,
            anchorNode: outsideNode,
            focusNode: outsideNode,
            toString: () => 'Outside message',
            getRangeAt: () => mockRange,
            removeAllRanges: jest.fn(),
        } as unknown as Selection);

        fireEvent.mouseUp(screen.getByTestId('inside-text'));
        expect(screen.queryByTestId('highlight-cite-button-post_cite_2')).not.toBeInTheDocument();
    });
});
