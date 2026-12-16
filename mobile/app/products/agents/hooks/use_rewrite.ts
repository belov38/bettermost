// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useCallback, useEffect, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';

import {rewriteMessage} from '@agents/actions/remote/agents';
import {rewriteStore, type RewriteState} from '@agents/store';
import {logWarning} from '@utils/log';

import type {RewriteAction} from '@agents/types';

const TIMEOUT_MS = 30000; // 30 seconds

const messages = defineMessages({
    rewriteError: {
        id: 'ai_rewrite.error.rewrite',
        defaultMessage: 'An error occurred while rewriting your message. Please try again.',
    },
    invalidResponse: {
        id: 'ai_rewrite.error.invalid_response',
        defaultMessage: 'Received an invalid response from AI. Please try again.',
    },
    timeout: {
        id: 'ai_rewrite.error.timeout',
        defaultMessage: 'The AI request timed out. Please try again.',
    },
});

type StartRewriteCallback = (
    serverUrl: string,
    message: string,
    action: RewriteAction,
    customPrompt: string | undefined,
    agentId: string | undefined,
    onSuccess: (rewrittenText: string) => void,
    onError: (error: string) => void,
) => void;

type UseRewriteReturn = {
    isProcessing: boolean;
    startRewrite: StartRewriteCallback;
    cancelRewrite: () => void;
};

/**
 * Hook that manages AI rewrite state across screens
 */
export const useRewrite = (): UseRewriteReturn => {
    const intl = useIntl();
    const [isProcessing, setIsProcessing] = useState(rewriteStore.isRewriteProcessing());
    const currentPromiseRef = useRef<Promise<{rewrittenText?: string; error?: unknown}> | null>(null);
    const timeoutRef = useRef<NodeJS.Timeout | null>(null);
    const isCancelledRef = useRef(false);

    // Subscribe to rewrite store changes
    useEffect(() => {
        const subscription = rewriteStore.observeRewriteState().subscribe((state) => {
            setIsProcessing(state.isProcessing);
        });

        return () => subscription.unsubscribe();
    }, []);

    const cancelRewrite = useCallback(() => {
        isCancelledRef.current = true;
        currentPromiseRef.current = null;
        rewriteStore.setRewriteProcessing(false, '');

        if (timeoutRef.current) {
            clearTimeout(timeoutRef.current);
            timeoutRef.current = null;
        }
    }, []);

    const startRewrite = useCallback((
        serverUrl: string,
        message: string,
        action: RewriteAction,
        customPrompt: string | undefined,
        agentId: string | undefined,
        onSuccess: (rewrittenText: string) => void,
        onError: (error: string) => void,
    ) => {
        if (rewriteStore.isRewriteProcessing()) {
            logWarning('[useRewrite] Rewrite already in progress');
            return;
        }

        rewriteStore.setRewriteProcessing(true, serverUrl);
        isCancelledRef.current = false;

        // Create timeout promise
        const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutRef.current = setTimeout(() => {
                reject(new Error('timeout'));
            }, TIMEOUT_MS);
        });

        const runRewrite = async () => {
            try {
                const rewritePromise = rewriteMessage(serverUrl, message, action, customPrompt, agentId);
                currentPromiseRef.current = rewritePromise;

                const result = await Promise.race([rewritePromise, timeoutPromise]);

                // Clear timeout if successful
                if (timeoutRef.current) {
                    clearTimeout(timeoutRef.current);
                    timeoutRef.current = null;
                }

                // Check if this is still the current promise (not cancelled)
                if (currentPromiseRef.current === rewritePromise && !isCancelledRef.current) {
                    // Handle error from remote action
                    if (result.error) {
                        logWarning('[useRewrite] Error from remote action:', result.error);
                        rewriteStore.setRewriteProcessing(false, '');
                        currentPromiseRef.current = null;
                        onError(intl.formatMessage(messages.rewriteError));
                        return;
                    }

                    // Ensure response is a valid non-empty string
                    const response = result.rewrittenText;
                    if (response && typeof response === 'string' && response.trim().length > 0) {
                        // If response is a JSON-encoded string, parse it to get actual newlines/escapes
                        let formattedResponse = response;
                        if (response.startsWith('"') && response.endsWith('"')) {
                            try {
                                formattedResponse = JSON.parse(response);
                            } catch (e) {
                                logWarning('[useRewrite] Failed to parse JSON-encoded response, using raw:', e);
                            }
                        }

                        rewriteStore.setRewriteProcessing(false, '');
                        currentPromiseRef.current = null;
                        onSuccess(formattedResponse);
                    } else {
                        logWarning('[useRewrite] Invalid or empty response received:', response);
                        rewriteStore.setRewriteProcessing(false, '');
                        currentPromiseRef.current = null;
                        onError(intl.formatMessage(messages.invalidResponse));
                    }
                } else if (isCancelledRef.current) {
                    // Operation was cancelled, just cleanup
                    rewriteStore.setRewriteProcessing(false, '');
                    currentPromiseRef.current = null;
                }
            } catch (error) {
                // Clear timeout on error
                if (timeoutRef.current) {
                    clearTimeout(timeoutRef.current);
                    timeoutRef.current = null;
                }

                // Only handle error if this is still the current promise and not cancelled
                if (currentPromiseRef.current && !isCancelledRef.current) {
                    logWarning('[useRewrite] Error:', error);

                    const errorMsg = error instanceof Error && error.message === 'timeout' ? messages.timeout : messages.rewriteError;

                    rewriteStore.setRewriteProcessing(false, '');
                    currentPromiseRef.current = null;
                    onError(intl.formatMessage(errorMsg));
                } else if (isCancelledRef.current) {
                    // Operation was cancelled, just cleanup
                    rewriteStore.setRewriteProcessing(false, '');
                    currentPromiseRef.current = null;
                }
            }
        };

        runRewrite();
    }, [intl]);

    return {
        isProcessing,
        startRewrite,
        cancelRewrite,
    };
};

/**
 * React hook to subscribe to rewrite state
 */
export function useRewriteState(): RewriteState {
    const [state, setState] = useState<RewriteState>(
        () => rewriteStore.getRewriteState(),
    );

    useEffect(() => {
        const subscription = rewriteStore.observeRewriteState().subscribe(setState);
        return () => subscription.unsubscribe();
    }, []);

    return state;
}
