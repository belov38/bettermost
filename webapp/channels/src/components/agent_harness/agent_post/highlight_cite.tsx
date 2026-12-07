// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FormattedMessage} from 'react-intl';

import {FormatQuoteOpenIcon} from '@mattermost/compass-icons/components';

export const AGENT_CITE_EVENT_NAME = 'bettermost:agent-cite';

export type AgentCiteEventDetail = {
    quote: string;
    sourceId: string;
};

export type Props = {
    postId: string;
    disabled?: boolean;
    children: React.ReactNode;
};

type FloatingSelectionState = {
    quote: string;
    top: number;
    left: number;
};

const FLOATING_BTN_WIDTH = 132;
const FLOATING_BTN_OFFSET_Y = 36;

const HighlightCite: React.FC<Props> = ({postId, disabled = false, children}) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [selectionState, setSelectionState] = useState<FloatingSelectionState | null>(null);

    const evaluateSelection = useCallback(() => {
        if (disabled || typeof window === 'undefined') {
            setSelectionState(null);
            return;
        }
        const container = containerRef.current;
        if (!container) {
            setSelectionState(null);
            return;
        }

        const selection = window.getSelection();
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
            setSelectionState(null);
            return;
        }

        const quote = selection.toString().trim();
        if (!quote) {
            setSelectionState(null);
            return;
        }

        const range = selection.getRangeAt(0);
        const commonAncestor = range.commonAncestorContainer;
        const anchorInside = Boolean(selection.anchorNode && container.contains(selection.anchorNode));
        const focusInside = Boolean(selection.focusNode && container.contains(selection.focusNode));
        const rangeInside = Boolean(commonAncestor && container.contains(commonAncestor));
        if (!rangeInside && !(anchorInside && focusInside)) {
            setSelectionState(null);
            return;
        }

        const containerRect = container.getBoundingClientRect();
        const rangeRect = range.getBoundingClientRect();
        const relTop = rangeRect.top - containerRect.top;
        let top = Math.max(0, (rangeRect.bottom - containerRect.top) + 6);
        if (relTop >= FLOATING_BTN_OFFSET_Y) {
            top = relTop - FLOATING_BTN_OFFSET_Y;
        }

        const maxLeft = Math.max(0, containerRect.width - FLOATING_BTN_WIDTH);
        const selectionMidX = (rangeRect.left - containerRect.left) + (rangeRect.width / 2);
        const centerLeft = selectionMidX - (FLOATING_BTN_WIDTH / 2);
        const left = Math.max(0, Math.min(maxLeft, centerLeft));

        setSelectionState({quote, top, left});
    }, [disabled]);

    useEffect(() => {
        if (disabled) {
            setSelectionState(null);
            return undefined;
        }

        const handleSelectionChange = () => {
            evaluateSelection();
        };
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                setSelectionState(null);
            }
        };

        document.addEventListener('selectionchange', handleSelectionChange);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('selectionchange', handleSelectionChange);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [disabled, evaluateSelection]);

    const handleCiteClick = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (!selectionState) {
            return;
        }
        const detail: AgentCiteEventDetail = {
            quote: selectionState.quote,
            sourceId: postId,
        };
        window.dispatchEvent(new CustomEvent<AgentCiteEventDetail>(AGENT_CITE_EVENT_NAME, {detail}));
        window.getSelection()?.removeAllRanges();
        setSelectionState(null);
    }, [postId, selectionState]);

    return (
        <div
            ref={containerRef}
            className='HighlightCite'
            onMouseUp={evaluateSelection}
            onKeyUp={evaluateSelection}
        >
            {children}
            {!disabled && selectionState && (
                <button
                    type='button'
                    className='HighlightCite__button'
                    style={{top: `${selectionState.top}px`, left: `${selectionState.left}px`}}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleCiteClick}
                    data-testid={`highlight-cite-button-${postId}`}
                >
                    <FormatQuoteOpenIcon size={14}/>
                    <FormattedMessage
                        id='agent_harness.post.quote_and_reply'
                        defaultMessage='Quote & reply'
                    />
                </button>
            )}
        </div>
    );
};

export default HighlightCite;
