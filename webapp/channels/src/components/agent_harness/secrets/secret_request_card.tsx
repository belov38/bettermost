// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useId, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    AlertOutlineIcon,
    CheckCircleOutlineIcon,
    CloseCircleOutlineIcon,
    EyeOffOutlineIcon,
    EyeOutlineIcon,
    LockOutlineIcon,
    ShieldLockOutlineIcon,
} from '@mattermost/compass-icons/components';

import {Client4} from 'mattermost-redux/client';

import {getIntl} from 'utils/i18n';

import './secret_request_card.scss';

export type SecretRequestState = 'pending' | 'submitted' | 'declined' | 'expired';

export type AgentSecretRequest = {
    id: string;
    thread_id: string;
    run_id: string;
    owner_user_id: string;
    title: string;
    description?: string;
    field_label: string;
    placeholder?: string;
    secret_name: string;
    state: SecretRequestState;
    created_at: number;
    expires_at: number;
};

export function isSecretRequestHttpsOrigin(): boolean {
    if (typeof window === 'undefined' || !window.location) {
        return false;
    }
    return window.location.protocol === 'https:';
}

function normalizeBasePath(basePath?: string): string {
    if (basePath !== undefined) {
        return basePath.replace(/\/+$/, '');
    }
    if (typeof window !== 'undefined') {
        const win = window as unknown as {basename?: string};
        if (typeof win.basename === 'string' && win.basename !== '/') {
            return win.basename.replace(/\/+$/, '');
        }
    }
    return '';
}

async function parseSecretApiError(response: Response): Promise<string> {
    try {
        const data = await response.json() as {message?: string};
        if (typeof data?.message === 'string' && data.message.trim().length > 0) {
            return data.message;
        }
    } catch {
        // Ignore parse failures and fall back to status-based copy.
    }
    const {formatMessage} = getIntl();
    switch (response.status) {
    case 403:
        return formatMessage({id: 'agent_harness.secret_request.forbidden', defaultMessage: 'Secure HTTPS connection or permission required.', description: 'Fallback error when submitting an agent credential is forbidden'});
    case 410:
        return formatMessage({id: 'agent_harness.secret_request.expired', defaultMessage: 'This request has expired. Ask the assistant to try again.', description: 'Fallback error for an expired agent credential request'});
    case 413:
        return formatMessage({id: 'agent_harness.secret_request.too_large', defaultMessage: 'The secret value is too large to submit.', description: 'Fallback error when an agent credential exceeds the size limit'});
    default:
        return formatMessage({id: 'agent_harness.secret_request.request_error', defaultMessage: 'Request failed ({status}).', description: 'HTTP status code when the server has no message for an agent credential request'}, {status: response.status});
    }
}

export async function fetchPendingSecretRequests(
    threadId: string,
    basePath?: string,
): Promise<AgentSecretRequest[]> {
    const base = normalizeBasePath(basePath);
    const options = Client4.getOptions({
        method: 'get',
    });
    const response = await fetch(
        `${base}/api/v4/harness/threads/${encodeURIComponent(threadId)}/secret-requests`,
        {
            ...options,
            credentials: 'same-origin',
            cache: 'no-store',
        },
    );
    if (!response.ok) {
        throw new Error(await parseSecretApiError(response));
    }
    const data = await response.json() as unknown;
    return Array.isArray(data) ? (data as AgentSecretRequest[]) : [];
}

export async function submitSecretRequest(
    requestId: string,
    value: string,
    basePath?: string,
): Promise<{status: 'submitted'}> {
    const base = normalizeBasePath(basePath);
    const options = Client4.getOptions({
        method: 'post',
        body: JSON.stringify({value}),
    });
    const response = await fetch(
        `${base}/api/v4/harness/secret-requests/${encodeURIComponent(requestId)}/submit`,
        {
            ...options,
            credentials: 'same-origin',
            cache: 'no-store',
        },
    );
    if (!response.ok) {
        throw new Error(await parseSecretApiError(response));
    }
    const data = await response.json() as {status?: string};
    return {status: data?.status === 'submitted' ? 'submitted' : 'submitted'};
}

export async function declineSecretRequest(
    requestId: string,
    basePath?: string,
): Promise<{status: 'declined'}> {
    const base = normalizeBasePath(basePath);
    const options = Client4.getOptions({
        method: 'post',
    });
    const response = await fetch(
        `${base}/api/v4/harness/secret-requests/${encodeURIComponent(requestId)}/decline`,
        {
            ...options,
            credentials: 'same-origin',
            cache: 'no-store',
        },
    );
    if (!response.ok) {
        throw new Error(await parseSecretApiError(response));
    }
    const data = await response.json() as {status?: string};
    return {status: data?.status === 'declined' ? 'declined' : 'declined'};
}

export type SecretRequestCardProps = {
    request: AgentSecretRequest;
    isHttps?: boolean;
    basePath?: string;
    onResolved?: (requestId: string, status: 'submitted' | 'declined') => void;
    onSubmitSecret?: (requestId: string, value: string) => Promise<{status: 'submitted'}>;
    onDeclineSecret?: (requestId: string) => Promise<{status: 'declined'}>;
};

export const SecretRequestCard: React.FC<SecretRequestCardProps> = ({
    request,
    isHttps,
    basePath,
    onResolved,
    onSubmitSecret,
    onDeclineSecret,
}) => {
    const {formatMessage} = useIntl();
    const inputId = useId();
    const privacyId = useId();
    const errorId = useId();

    // Uncontrolled DOM ref: the secret value is NEVER stored in React state or Redux.
    const inputRef = useRef<HTMLInputElement | null>(null);
    const inFlightRef = useRef(false);

    const [hasValue, setHasValue] = useState(false);
    const [revealed, setRevealed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [resolvedState, setResolvedState] = useState<SecretRequestState>(request.state);

    const httpsAllowed = isHttps ?? isSecretRequestHttpsOrigin();

    const scrubInput = useCallback(() => {
        if (inputRef.current) {
            inputRef.current.value = '';
        }
        setHasValue(false);
        setRevealed(false);
    }, []);

    // Callback ref scrubs the DOM element synchronously when React detaches it on unmount.
    const setInputRef = useCallback((el: HTMLInputElement | null) => {
        if (el === null && inputRef.current) {
            inputRef.current.value = '';
        }
        inputRef.current = el;
    }, []);

    // Always scrub the uncontrolled DOM input on unmount or when request changes.
    useEffect(() => {
        const el = inputRef.current;
        setResolvedState(request.state);
        setErrorText(null);
        scrubInput();
        return () => {
            if (el) {
                el.value = '';
            }
        };
    }, [request.id, request.state, scrubInput]);

    const handleInput = useCallback((event: React.FormEvent<HTMLInputElement>) => {
        const nextHasValue = event.currentTarget.value.trim().length > 0;
        setHasValue(nextHasValue);
        if (errorText) {
            setErrorText(null);
        }
    }, [errorText]);

    const handleSubmit = useCallback(async (event: React.FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!httpsAllowed || inFlightRef.current) {
            return;
        }
        const rawValue = inputRef.current?.value ?? '';

        if (rawValue.trim().length === 0) {
            scrubInput();
            setErrorText(formatMessage({
                id: 'agent_harness.secret_request.empty_error',
                defaultMessage: 'Please enter a value before sending.',
            }));
            return;
        }

        inFlightRef.current = true;
        setSubmitting(true);
        setErrorText(null);
        try {
            if (onSubmitSecret) {
                await onSubmitSecret(request.id, rawValue);
            } else {
                await submitSecretRequest(request.id, rawValue, basePath);
            }

            // Scrub the DOM input immediately once the server confirms 200 OK.
            scrubInput();
            setResolvedState('submitted');
            onResolved?.(request.id, 'submitted');
        } catch (err) {
            // Preserve the uncontrolled DOM input on error so the user can retry without retyping.
            const msg = err instanceof Error && err.message ? err.message : formatMessage({
                id: 'agent_harness.secret_request.submit_failed',
                defaultMessage: 'Could not send secret securely. Please try again.',
            });
            setErrorText(msg);
        } finally {
            inFlightRef.current = false;
            setSubmitting(false);
        }
    }, [basePath, formatMessage, httpsAllowed, onResolved, onSubmitSecret, request.id, scrubInput]);

    const handleDecline = useCallback(async () => {
        if (inFlightRef.current) {
            return;
        }
        scrubInput();
        inFlightRef.current = true;
        setSubmitting(true);
        setErrorText(null);
        try {
            if (onDeclineSecret) {
                await onDeclineSecret(request.id);
            } else {
                await declineSecretRequest(request.id, basePath);
            }
            setResolvedState('declined');
            onResolved?.(request.id, 'declined');
        } catch (err) {
            const msg = err instanceof Error && err.message ? err.message : formatMessage({
                id: 'agent_harness.secret_request.decline_failed',
                defaultMessage: 'Could not decline this request. Please try again.',
            });
            setErrorText(msg);
        } finally {
            inFlightRef.current = false;
            setSubmitting(false);
        }
    }, [basePath, formatMessage, onDeclineSecret, onResolved, request.id, scrubInput]);

    if (resolvedState !== 'pending') {
        const isSubmitted = resolvedState === 'submitted';
        return (
            <div
                className='SecretRequestCard SecretRequestCard--resolved'
                data-testid={`secret-request-resolved-${request.id}`}
            >
                <div className='SecretRequestCard__resolvedRow'>
                    {isSubmitted ? (
                        <CheckCircleOutlineIcon
                            size={16}
                            aria-hidden='true'
                        />
                    ) : (
                        <CloseCircleOutlineIcon
                            size={16}
                            aria-hidden='true'
                        />
                    )}
                    <span>
                        {request.title}
                        {' · '}
                        {isSubmitted && (
                            <FormattedMessage
                                id='agent_harness.secret_request.state_submitted'
                                defaultMessage='Sent securely (not saved in chat)'
                            />
                        )}
                        {resolvedState === 'declined' && (
                            <FormattedMessage
                                id='agent_harness.secret_request.state_declined'
                                defaultMessage='Declined'
                            />
                        )}
                        {resolvedState === 'expired' && (
                            <FormattedMessage
                                id='agent_harness.secret_request.state_expired'
                                defaultMessage='Expired'
                            />
                        )}
                    </span>
                </div>
            </div>
        );
    }

    const fieldLabel = request.field_label?.trim() || request.title;

    return (
        <form
            className='SecretRequestCard'
            data-testid={`secret-request-card-${request.id}`}
            onSubmit={handleSubmit}
            autoComplete='off'
        >
            <div className='SecretRequestCard__header'>
                <span
                    className='SecretRequestCard__badge'
                    data-testid='secret-request-private-badge'
                >
                    <LockOutlineIcon
                        size={14}
                        aria-hidden='true'
                    />
                    <FormattedMessage
                        id='agent_harness.secret_request.private_badge'
                        defaultMessage='Private · Only visible to you'
                    />
                </span>
            </div>

            <div className='SecretRequestCard__titleGroup'>
                <h4 className='SecretRequestCard__title'>{request.title}</h4>
                {request.description && request.description.trim().length > 0 && (
                    <p className='SecretRequestCard__description'>{request.description}</p>
                )}
            </div>

            {!httpsAllowed && (
                <div
                    className='SecretRequestCard__httpsWarning'
                    role='alert'
                    data-testid='secret-request-https-warning'
                >
                    <AlertOutlineIcon
                        size={16}
                        aria-hidden='true'
                    />
                    <span>
                        <FormattedMessage
                            id='agent_harness.secret_request.https_required'
                            defaultMessage='Secure connection required. For your safety, secrets can only be sent over HTTPS.'
                        />
                    </span>
                </div>
            )}

            <div className='SecretRequestCard__fieldGroup'>
                <label
                    className='SecretRequestCard__label'
                    htmlFor={inputId}
                >
                    {fieldLabel}
                </label>
                <div className='SecretRequestCard__inputRow'>
                    <input
                        id={inputId}
                        ref={setInputRef}
                        type={revealed ? 'text' : 'password'}
                        className='SecretRequestCard__input'
                        data-testid='secret-request-input'
                        autoComplete='new-password'
                        autoCorrect='off'
                        autoCapitalize='off'
                        spellCheck={false}
                        data-1p-ignore='true'
                        data-lpignore='true'
                        data-bwignore='true'
                        placeholder={request.placeholder || formatMessage({
                            id: 'agent_harness.secret_request.default_placeholder',
                            defaultMessage: 'Paste or type secret value',
                        })}
                        disabled={!httpsAllowed || submitting}
                        aria-invalid={errorText !== null || undefined}
                        aria-describedby={errorText ? `${privacyId} ${errorId}` : privacyId}
                        onInput={handleInput}
                    />
                    <button
                        type='button'
                        className='SecretRequestCard__toggleBtn'
                        data-testid='secret-request-toggle-visibility'
                        disabled={!httpsAllowed || submitting}
                        aria-pressed={revealed}
                        aria-label={revealed ? formatMessage({
                            id: 'agent_harness.secret_request.hide_secret',
                            defaultMessage: 'Hide secret',
                        }) : formatMessage({
                            id: 'agent_harness.secret_request.show_secret',
                            defaultMessage: 'Show secret',
                        })}
                        onClick={() => setRevealed((prev) => !prev)}
                    >
                        {revealed ? (
                            <EyeOffOutlineIcon
                                size={16}
                                aria-hidden='true'
                            />
                        ) : (
                            <EyeOutlineIcon
                                size={16}
                                aria-hidden='true'
                            />
                        )}
                    </button>
                </div>
            </div>

            {errorText && (
                <p
                    id={errorId}
                    role='alert'
                    className='SecretRequestCard__error'
                    data-testid='secret-request-error'
                >
                    {errorText}
                </p>
            )}

            <div className='SecretRequestCard__footer'>
                <p
                    id={privacyId}
                    className='SecretRequestCard__privacyNote'
                >
                    <ShieldLockOutlineIcon
                        size={14}
                        aria-hidden='true'
                    />
                    <FormattedMessage
                        id='agent_harness.secret_request.privacy_note'
                        defaultMessage='Encrypted in memory for one-time use. Never posted to chat or shown to teammates.'
                    />
                </p>

                <div className='SecretRequestCard__actions'>
                    <button
                        type='button'
                        className='SecretRequestCard__declineBtn'
                        data-testid='secret-request-decline'
                        disabled={submitting}
                        onClick={handleDecline}
                    >
                        <FormattedMessage
                            id='agent_harness.secret_request.decline'
                            defaultMessage='Decline'
                        />
                    </button>
                    <button
                        type='submit'
                        className='SecretRequestCard__submitBtn'
                        data-testid='secret-request-submit'
                        disabled={!httpsAllowed || submitting || !hasValue}
                    >
                        <LockOutlineIcon
                            size={14}
                            aria-hidden='true'
                        />
                        <FormattedMessage
                            id='agent_harness.secret_request.send_securely'
                            defaultMessage='Send securely'
                        />
                    </button>
                </div>
            </div>
        </form>
    );
};

export type SecretRequestCardListProps = {
    threadId: string;
    active?: boolean;
    pollIntervalMs?: number;
    isHttps?: boolean;
    basePath?: string;
};

/**
 * Drop-in container that polls pending private secret requests for the current user
 * in a thread and renders SecretRequestCard items inline.
 */
export const SecretRequestCardList: React.FC<SecretRequestCardListProps> = ({
    threadId,
    active = true,
    pollIntervalMs = 2000,
    isHttps,
    basePath,
}) => {
    const {formatMessage} = useIntl();
    const [requests, setRequests] = useState<AgentSecretRequest[]>([]);
    const currentThreadIdRef = useRef(threadId);
    currentThreadIdRef.current = threadId;

    const httpsAllowed = isHttps ?? isSecretRequestHttpsOrigin();

    useEffect(() => {
        // Immediately clear stale cards whenever threadId or active state changes.
        setRequests([]);

        if (!active || !threadId || !httpsAllowed) {
            return undefined;
        }

        const requestThreadId = threadId;
        let cancelled = false;

        const load = async () => {
            try {
                const list = await fetchPendingSecretRequests(requestThreadId, basePath);
                if (!cancelled && currentThreadIdRef.current === requestThreadId) {
                    setRequests(list.filter((item) => item.thread_id === requestThreadId));
                }
            } catch {
                // Silent poll failure; next poll retries cleanly without resurrecting stale thread cards.
            }
        };

        load();
        const timer = window.setInterval(load, pollIntervalMs);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [active, basePath, httpsAllowed, pollIntervalMs, threadId]);

    const handleResolved = useCallback((requestId: string) => {
        setRequests((prev) => prev.filter((item) => item.id !== requestId));
    }, []);

    const visibleRequests = requests.filter((req) => req.thread_id === threadId);

    if (visibleRequests.length === 0) {
        return null;
    }

    const rejectMismatchedRequest = () => Promise.reject(new Error(formatMessage({
        id: 'agent_harness.secret_request.wrong_thread',
        defaultMessage: 'This secret request belongs to a different thread.',
        description: 'An agent asked for a credential in a different chat from the one currently open.',
    })));

    return (
        <div
            className='SecretRequestCardList'
            data-testid='secret-request-card-list'
        >
            {visibleRequests.map((req) => (
                <SecretRequestCard
                    key={`${threadId}:${req.id}`}
                    request={req}
                    isHttps={isHttps}
                    basePath={basePath}
                    onResolved={handleResolved}
                    onSubmitSecret={(requestId, value) => {
                        if (req.thread_id !== threadId || req.thread_id !== currentThreadIdRef.current) {
                            return rejectMismatchedRequest();
                        }
                        return submitSecretRequest(requestId, value, basePath);
                    }}
                    onDeclineSecret={(requestId) => {
                        if (req.thread_id !== threadId || req.thread_id !== currentThreadIdRef.current) {
                            return rejectMismatchedRequest();
                        }
                        return declineSecretRequest(requestId, basePath);
                    }}
                />
            ))}
        </div>
    );
};

export default SecretRequestCard;
