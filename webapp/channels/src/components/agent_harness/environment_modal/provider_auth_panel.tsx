// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    AlertCircleOutlineIcon,
    CheckCircleOutlineIcon,
    ContentCopyIcon,
    KeyVariantIcon,
    LogoutVariantIcon,
    OpenInNewIcon,
    RefreshIcon,
} from '@mattermost/compass-icons/components';
import type {
    AgentProviderAuthAttempt,
    AgentProviderInstance,
    ProviderAuthMethod,
    ProviderAuthUpstreamInfo,
} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {AdminInstructions, RemoveAccessButton} from './connection_controls';

const POLL_INTERVAL_MS = 1200;
const MAX_TRANSIENT_POLL_ERRORS = 5;

type AuthModeTab = 'device_code' | 'browser_callback' | 'api_key' | 'upstream_api_key' | 'terminal';

type Props = {
    provider: AgentProviderInstance;
    displayName: string;
    isConnected: boolean;
    runnerOnline: boolean;
    setupCommand: string;
    workspaceRoot?: string;
    probing: boolean;
    copiedKey: string | null;
    isHttps?: boolean;
    onCopyText: (key: string, value: string) => void;
    onProbeProviders: () => void;
    onRefreshProviders: () => void;
    onAnnounce: (msg: string) => void;
    onSigningInChange?: (providerId: string, active: boolean) => void;
    onWakeWorkspace?: () => void;
    waking?: boolean;
};

export function isHttpsOrigin(): boolean {
    if (typeof window === 'undefined' || !window.location) {
        return false;
    }
    return window.location.protocol === 'https:';
}

function isTerminalAttemptState(state?: AgentProviderAuthAttempt['state']): boolean {
    return state === 'succeeded' || state === 'failed' || state === 'canceled' || state === 'expired';
}

function isPermanentPollError(err: unknown): boolean {
    if (!err || typeof err !== 'object') {
        return false;
    }
    const status = (err as {status_code?: number; status?: number}).status_code ?? (err as {status?: number}).status;
    return status === 400 || status === 401 || status === 403 || status === 404 || status === 409;
}

function formatRemainingCountdown(expiresAt?: number, nowMs?: number): string {
    if (!expiresAt) {
        return '';
    }
    const diffSec = Math.max(0, Math.floor((expiresAt - (nowMs ?? Date.now())) / 1000));
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function defaultTabForProvider(provider: AgentProviderInstance, methods: ProviderAuthMethod[]): AuthModeTab {
    if (provider.driver_kind === 'codex') {
        if (methods.includes('device_code')) {
            return 'device_code';
        }
        if (methods.includes('browser_callback')) {
            return 'browser_callback';
        }
        if (methods.includes('api_key')) {
            return 'api_key';
        }
        return 'terminal';
    }
    if (provider.driver_kind === 'claude') {
        if (methods.includes('api_key')) {
            return 'api_key';
        }
        return 'terminal';
    }
    if (provider.driver_kind === 'opencode') {
        if (methods.includes('upstream_api_key')) {
            return 'upstream_api_key';
        }
        return 'terminal';
    }
    if (provider.driver_kind === 'antigravity') {
        if (methods.includes('browser_callback')) {
            return 'browser_callback';
        }
        if (methods.includes('upstream_api_key')) {
            return 'upstream_api_key';
        }
        return 'terminal';
    }
    return 'terminal';
}

const ProviderAuthPanel: React.FC<Props> = ({
    provider,
    displayName,
    isConnected,
    runnerOnline,
    setupCommand,
    workspaceRoot,
    probing,
    copiedKey,
    isHttps,
    onCopyText,
    onProbeProviders,
    onRefreshProviders,
    onAnnounce,
    onSigningInChange,
    onWakeWorkspace,
    waking,
}) => {
    const {formatMessage} = useIntl();

    const secureTransport = isHttps ?? isHttpsOrigin();

    const advertisedMethods = useMemo(
        () => provider.capabilities?.auth_methods ?? [],
        [provider.capabilities?.auth_methods],
    );
    const authSource = provider.capabilities?.auth_source;
    const authUpstreams = useMemo(
        () => {
            const list = provider.capabilities?.auth_upstreams ?? [];
            if (provider.driver_kind !== 'antigravity') {
                return list;
            }

            // Translate only Antigravity's built-in key names. Preserve the
            // IDs and connection flags sent by the runner.
            const upstreams: ProviderAuthUpstreamInfo[] = list.length ? list : [
                {id: 'gemini', display_name: 'Gemini'},
                {id: 'vertex', display_name: 'Vertex AI'},
            ];
            return upstreams.map((entry) => {
                const name = {gemini: 'Gemini', vertex: 'Vertex AI'}[entry.id];
                if (!name || (entry.display_name !== name && entry.display_name !== `${name} API key`)) {
                    return entry;
                }
                return {
                    ...entry,
                    display_name: formatMessage({
                        id: 'agent_harness.provider_auth.upstream_api_key_label',
                        defaultMessage: '{upstream} API key',
                    }, {upstream: name}),
                };
            });
        },
        [provider.capabilities?.auth_upstreams, provider.driver_kind, formatMessage],
    );

    const hasInteractiveAuth = advertisedMethods.some((m) => m !== 'sign_out');
    const canSignOut = advertisedMethods.includes('sign_out') && authSource === 'managed_store';

    const [showOtherMethods, setShowOtherMethods] = useState(false);
    const [activeTab, setActiveTab] = useState<AuthModeTab>(() => defaultTabForProvider(provider, advertisedMethods));
    const [attempt, setAttempt] = useState<AgentProviderAuthAttempt | null>(null);
    const [busy, setBusy] = useState(false);
    const [signingOutKey, setSigningOutKey] = useState<string | null>(null);
    const [localError, setLocalError] = useState<string | null>(null);
    const [selectedUpstream, setSelectedUpstream] = useState<string>(
        () => authUpstreams.find((u) => !u.configured)?.id || authUpstreams[0]?.id || (provider.driver_kind === 'antigravity' ? 'gemini' : 'openrouter'),
    );
    const [showAddAnotherOpenCode, setShowAddAnotherOpenCode] = useState(false);
    const [showTerminalFallback, setShowTerminalFallback] = useState(false);
    const [nowMs, setNowMs] = useState<number>(() => Date.now());

    // Uncontrolled refs for sensitive values so keys & callback URLs never enter React state or DevTools (P2-6)
    const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
    const callbackUrlInputRef = useRef<HTMLInputElement | null>(null);
    const tabRefs = useRef<Partial<Record<AuthModeTab, HTMLButtonElement | null>>>({});

    const mountedRef = useRef(true);
    const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastAnnouncedStateRef = useRef<string>('');

    const clearSensitiveDomInputs = useCallback(() => {
        if (apiKeyInputRef.current) {
            apiKeyInputRef.current.value = '';
        }
        if (callbackUrlInputRef.current) {
            callbackUrlInputRef.current.value = '';
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (pollTimerRef.current) {
                clearTimeout(pollTimerRef.current);
                pollTimerRef.current = null;
            }

            // Scrub write-only uncontrolled DOM inputs on unmount (never clear parent signing-in badge on collapse!)
            clearSensitiveDomInputs();
        };
    }, [clearSensitiveDomInputs]);

    // Keep selectedUpstream valid if capabilities update
    useEffect(() => {
        if (authUpstreams.length > 0 && !authUpstreams.some((u) => u.id === selectedUpstream)) {
            setSelectedUpstream(authUpstreams.find((u) => !u.configured)?.id || authUpstreams[0].id);
        }
    }, [authUpstreams, selectedUpstream]);

    const isSigningIn = Boolean(attempt && !isTerminalAttemptState(attempt.state) && attempt.method !== 'sign_out');
    useEffect(() => {
        if (attempt) {
            onSigningInChange?.(provider.id, isSigningIn);
        }
    }, [provider.id, attempt, isSigningIn, onSigningInChange]);

    // Countdown tick while waiting on an expiring challenge
    useEffect(() => {
        if (!attempt || isTerminalAttemptState(attempt.state) || !attempt.expires_at) {
            return undefined;
        }
        const id = setInterval(() => {
            setNowMs(Date.now());
        }, 1000);
        return () => clearInterval(id);
    }, [attempt]);

    // Resume any active session-bound attempt when reopening the card (never auto-starts a new one!)
    useEffect(() => {
        if (!secureTransport || !runnerOnline || !provider.enabled || !hasInteractiveAuth) {
            return undefined;
        }
        let canceled = false;
        Client4.getActiveHarnessProviderAuth(provider.id).then((active) => {
            if (canceled || !mountedRef.current) {
                return;
            }
            if (!active) {
                onSigningInChange?.(provider.id, false);
                return;
            }
            setAttempt(active);
            onSigningInChange?.(provider.id, !isTerminalAttemptState(active.state) && active.method !== 'sign_out');
            if (active.method === 'device_code' || active.method === 'browser_callback' || active.method === 'api_key' || active.method === 'upstream_api_key') {
                setActiveTab(active.method);
            }
        }).catch(() => {
            // Ignore resume lookup errors; user can start a fresh attempt
        });
        return () => {
            canceled = true;
        };
    }, [secureTransport, provider.id, provider.enabled, runnerOnline, hasInteractiveAuth, onSigningInChange]);

    // Poll active non-terminal attempt via session-bound HTTPS GET (Cache-Control: no-store)
    useEffect(() => {
        if (!attempt || isTerminalAttemptState(attempt.state)) {
            return undefined;
        }
        let canceled = false;
        let transientErrors = 0;

        const scheduleNext = () => {
            pollTimerRef.current = setTimeout(async () => {
                if (canceled || !mountedRef.current) {
                    return;
                }
                try {
                    const updated = await Client4.getHarnessProviderAuthAttempt(provider.id, attempt.attempt_id);
                    if (canceled || !mountedRef.current) {
                        return;
                    }
                    transientErrors = 0;
                    setAttempt(updated);
                    if (isTerminalAttemptState(updated.state)) {
                        clearSensitiveDomInputs();
                        onSigningInChange?.(provider.id, false);
                        if (updated.state === 'succeeded') {
                            setShowAddAnotherOpenCode(false);
                            onRefreshProviders();
                        }
                    } else {
                        scheduleNext();
                    }
                } catch (err) {
                    if (canceled || !mountedRef.current) {
                        return;
                    }
                    transientErrors++;

                    // End polling and clear challenge data immediately on definitive session loss (404/401/403/409/400) or bounded transient failures (P2-5)
                    if (isPermanentPollError(err) || transientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
                        clearSensitiveDomInputs();
                        onSigningInChange?.(provider.id, false);
                        setAttempt({
                            ...attempt,
                            state: 'expired',
                            verification_uri: undefined,
                            user_code: undefined,
                            authorize_url: undefined,
                            callback_prefix: undefined,
                            error_code: 'session_ended',
                            error_message: formatMessage({
                                id: 'agent_harness.provider_auth.expired_msg',
                                defaultMessage: 'This sign-in session has ended. Start again to get a new link.',
                            }),
                        });
                        return;
                    }
                    scheduleNext();
                }
            }, POLL_INTERVAL_MS);
        };
        scheduleNext();
        return () => {
            canceled = true;
            if (pollTimerRef.current) {
                clearTimeout(pollTimerRef.current);
                pollTimerRef.current = null;
            }
        };
    }, [attempt, provider.id, clearSensitiveDomInputs, onRefreshProviders, onSigningInChange, formatMessage]);

    // Announce state transitions through parent polite live region
    useEffect(() => {
        if (!attempt) {
            return;
        }
        const key = `${attempt.attempt_id}:${attempt.state}:${attempt.error_code ?? ''}`;
        if (lastAnnouncedStateRef.current === key) {
            return;
        }
        lastAnnouncedStateRef.current = key;
        if (attempt.state === 'awaiting_device_code') {
            onAnnounce(formatMessage({
                id: 'agent_harness.provider_auth.announce_device_ready',
                defaultMessage: 'Device sign-in code ready for {provider}.',
            }, {provider: displayName}));
        } else if (attempt.state === 'awaiting_callback') {
            onAnnounce(formatMessage({
                id: 'agent_harness.provider_auth.announce_callback_ready',
                defaultMessage: 'Sign-in link ready for {provider}.',
            }, {provider: displayName}));
        } else if (attempt.state === 'verifying') {
            onAnnounce(formatMessage({
                id: 'agent_harness.provider_auth.announce_verifying',
                defaultMessage: 'Checking {provider} connection.',
            }, {provider: displayName}));
        } else if (attempt.state === 'succeeded') {
            if (attempt.method === 'sign_out') {
                onAnnounce(formatMessage({
                    id: 'agent_harness.provider_auth.announce_signed_out',
                    defaultMessage: '{provider} credentials removed.',
                }, {provider: displayName}));
            } else if (attempt.verification_status === 'saved_unverified') {
                onAnnounce(formatMessage({
                    id: 'agent_harness.provider_auth.announce_saved_unverified',
                    defaultMessage: 'API key saved for {provider}. It will be verified on your next request.',
                }, {provider: displayName}));
            } else {
                onAnnounce(formatMessage({
                    id: 'agent_harness.provider_auth.announce_connected',
                    defaultMessage: '{provider} connected.',
                }, {provider: displayName}));
            }
        } else if (attempt.state === 'canceled') {
            onAnnounce(formatMessage({
                id: 'agent_harness.provider_auth.announce_canceled',
                defaultMessage: 'Sign-in canceled.',
            }));
        } else if (attempt.state === 'expired') {
            onAnnounce(formatMessage({
                id: 'agent_harness.provider_auth.announce_expired',
                defaultMessage: 'Sign-in session ended.',
            }));
        }
    }, [attempt, displayName, formatMessage, onAnnounce]);

    const handleStartMethod = useCallback(async (method: ProviderAuthMethod, extra?: {api_key?: string; upstream_id?: string}) => {
        setBusy(true);
        setLocalError(null);
        try {
            const started = await Client4.startHarnessProviderAuth(provider.id, {
                method,
                ...(extra?.api_key ? {api_key: extra.api_key} : {}),
                ...(extra?.upstream_id ? {upstream_id: extra.upstream_id} : {}),
            });
            if (!mountedRef.current) {
                return;
            }
            setAttempt(started);
            if (isTerminalAttemptState(started.state)) {
                onSigningInChange?.(provider.id, false);
                if (started.state === 'succeeded') {
                    setShowAddAnotherOpenCode(false);
                    onRefreshProviders();
                }
            } else if (method !== 'sign_out') {
                onSigningInChange?.(provider.id, true);
            }
        } catch (err) {
            if (!mountedRef.current) {
                return;
            }
            const msg = err instanceof Error ? err.message : formatMessage({
                id: 'agent_harness.provider_auth.start_failed',
                defaultMessage: 'Couldn’t start sign-in. Try again.',
            });
            setLocalError(msg);
        } finally {
            if (mountedRef.current) {
                setBusy(false);
            }
        }
    }, [provider.id, formatMessage, onRefreshProviders, onSigningInChange]);

    const handleCancelAttempt = useCallback(async () => {
        if (!attempt) {
            return;
        }
        setBusy(true);
        setLocalError(null);
        clearSensitiveDomInputs();
        try {
            const canceled = await Client4.cancelHarnessProviderAuthAttempt(provider.id, attempt.attempt_id);
            if (mountedRef.current) {
                setAttempt(canceled);
                onSigningInChange?.(provider.id, false);
            }
        } catch (err) {
            if (mountedRef.current) {
                setLocalError(err instanceof Error ? err.message : formatMessage({
                    id: 'agent_harness.provider_auth.cancel_failed',
                    defaultMessage: 'Couldn’t cancel sign-in.',
                }));
            }
        } finally {
            if (mountedRef.current) {
                setBusy(false);
            }
        }
    }, [attempt, provider.id, clearSensitiveDomInputs, formatMessage, onSigningInChange]);

    const handleSubmitCallback = useCallback(async (e: React.FormEvent) => {
        e.preventDefault();
        if (!attempt) {
            return;
        }
        const trimmed = (callbackUrlInputRef.current?.value ?? '').trim();
        if (callbackUrlInputRef.current) {
            callbackUrlInputRef.current.value = '';
        }
        if (!trimmed) {
            if (provider.driver_kind === 'antigravity') {
                setLocalError(formatMessage({
                    id: 'agent_harness.provider_auth.antigravity_callback_required',
                    defaultMessage: 'Paste the code or the full URL from the Antigravity page.',
                }));
            } else {
                setLocalError(formatMessage({
                    id: 'agent_harness.provider_auth.callback_required',
                    defaultMessage: 'Paste the complete return address from the sign-in tab. It should start with {prefix}.',
                }, {prefix: attempt.callback_prefix || 'http://127.0.0.1'}));
            }
            return;
        }
        setBusy(true);
        setLocalError(null);
        try {
            const updated = await Client4.submitHarnessProviderAuthCallback(provider.id, attempt.attempt_id, {
                callback_url: trimmed,
            });
            if (mountedRef.current) {
                setAttempt(updated);
                if (isTerminalAttemptState(updated.state)) {
                    onSigningInChange?.(provider.id, false);
                }
            }
        } catch (err) {
            if (mountedRef.current) {
                setLocalError(err instanceof Error ? err.message : formatMessage({
                    id: 'agent_harness.provider_auth.submit_failed',
                    defaultMessage: 'Couldn’t submit return address. Try again.',
                }));
            }
        } finally {
            if (mountedRef.current) {
                setBusy(false);
            }
        }
    }, [attempt, provider.id, provider.driver_kind, formatMessage, onSigningInChange]);

    const handleSubmitApiKey = useCallback(async (e: React.FormEvent, method: 'api_key' | 'upstream_api_key') => {
        e.preventDefault();
        const trimmed = (apiKeyInputRef.current?.value ?? '').trim();
        if (apiKeyInputRef.current) {
            apiKeyInputRef.current.value = '';
        }
        if (!trimmed) {
            setLocalError(formatMessage({
                id: 'agent_harness.provider_auth.key_required',
                defaultMessage: 'Enter an API key first.',
            }));
            return;
        }
        await handleStartMethod(method, {
            api_key: trimmed,
            ...(method === 'upstream_api_key' ? {upstream_id: selectedUpstream} : {}),
        });
    }, [selectedUpstream, handleStartMethod, formatMessage]);

    const handleSignOut = useCallback(async (upstreamId?: string) => {
        const key = upstreamId || 'all';
        setSigningOutKey(key);
        setLocalError(null);
        try {
            const started = await Client4.startHarnessProviderAuth(provider.id, {
                method: 'sign_out',
                ...(upstreamId ? {upstream_id: upstreamId} : {}),
            });
            if (mountedRef.current) {
                setAttempt(started);
                if (started.state === 'succeeded') {
                    onRefreshProviders();
                }
            }
        } catch (err) {
            if (mountedRef.current) {
                setLocalError(err instanceof Error ? err.message : formatMessage({
                    id: 'agent_harness.provider_auth.signout_failed',
                    defaultMessage: 'Couldn’t remove credentials. Try again.',
                }));
            }
        } finally {
            if (mountedRef.current) {
                setSigningOutKey(null);
            }
        }
    }, [provider.id, formatMessage, onRefreshProviders]);

    const renderTerminalFallback = () => {
        if (!setupCommand) {
            return null;
        }
        return (
            <div className='AgentSettings__terminalBox'>
                <div className='AgentSettings__setupSubhead'>
                    <FormattedMessage
                        id='agent_harness.provider_setup.terminal_heading'
                        defaultMessage='On the machine or container running this workspace, run:'
                    />
                </div>
                <div className='AgentSettings__cmdRow'>
                    <code className='AgentSettings__cmdCode'>{setupCommand}</code>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-xs'
                        onClick={() => onCopyText(`cmd-${provider.id}`, setupCommand)}
                        data-testid={`agent-provider-copy-cmd-${provider.driver_kind}`}
                    >
                        <ContentCopyIcon size={13}/>
                        {copiedKey === `cmd-${provider.id}` ? (
                            <FormattedMessage
                                id='agent_harness.modal.copied_short'
                                defaultMessage='Copied'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.modal.copy'
                                defaultMessage='Copy'
                            />
                        )}
                    </button>
                </div>
                {workspaceRoot && (
                    <p className='AgentSettings__helperText'>
                        <FormattedMessage
                            id='agent_harness.provider_setup.runner_home_hint'
                            defaultMessage='Run this as the workspace runner user ({workspace}).'
                            values={{workspace: workspaceRoot}}
                        />
                    </p>
                )}
                <div className='AgentSettings__setupFooter'>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-sm'
                        disabled={probing}
                        onClick={onProbeProviders}
                        data-testid={`agent-provider-check-btn-${provider.driver_kind}`}
                    >
                        <RefreshIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.provider_setup.finished_check'
                            defaultMessage='I’ve finished — check connection'
                        />
                    </button>
                </div>
            </div>
        );
    };

    const renderAttemptBanner = () => {
        if (!attempt) {
            return null;
        }
        if (attempt.state === 'verifying' || attempt.state === 'starting') {
            return (
                <div
                    className='AgentSettings__authStatus'
                    data-testid={`agent-provider-auth-status-${provider.driver_kind}`}
                >
                    <RefreshIcon
                        size={14}
                        className='AgentSettings__spin'
                    />
                    <span>
                        {attempt.state === 'verifying' ? (
                            <FormattedMessage
                                id='agent_harness.provider_auth.checking_connection'
                                defaultMessage='Checking connection…'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.provider_auth.starting'
                                defaultMessage='Starting sign-in…'
                            />
                        )}
                    </span>
                </div>
            );
        }
        if (attempt.state === 'succeeded') {
            let successText: React.ReactNode = (
                <FormattedMessage
                    id='agent_harness.provider_auth.connected_ok'
                    defaultMessage='Connected.'
                />
            );
            if (attempt.method === 'sign_out') {
                successText = (
                    <FormattedMessage
                        id='agent_harness.provider_auth.removed_ok'
                        defaultMessage='Credentials removed.'
                    />
                );
            } else if (attempt.verification_status === 'saved_unverified') {
                successText = (
                    <FormattedMessage
                        id='agent_harness.provider_auth.saved_unverified_ok'
                        defaultMessage='API key saved. {provider} will verify it on your next request.'
                        values={{provider: displayName}}
                    />
                );
            }
            return (
                <div
                    className='AgentSettings__authSuccess'
                    data-testid={`agent-provider-auth-success-${provider.driver_kind}`}
                >
                    <CheckCircleOutlineIcon size={15}/>
                    <span>{successText}</span>
                </div>
            );
        }
        if (attempt.state === 'canceled') {
            return (
                <div className='AgentSettings__authNotice'>
                    <FormattedMessage
                        id='agent_harness.provider_auth.canceled_msg'
                        defaultMessage='Sign-in canceled.'
                    />
                </div>
            );
        }
        if (attempt.state === 'expired') {
            return (
                <div
                    className='AgentSettings__fieldError'
                    role='alert'
                    data-testid={`agent-provider-auth-expired-${provider.driver_kind}`}
                >
                    <AlertCircleOutlineIcon size={14}/>
                    <span>
                        {attempt.error_message || formatMessage({
                            id: 'agent_harness.provider_auth.expired_msg',
                            defaultMessage: 'This sign-in session has ended. Start again to get a new link.',
                        })}
                    </span>
                </div>
            );
        }
        if (attempt.state === 'failed') {
            return (
                <div
                    className='AgentSettings__authFailure'
                    role='alert'
                >
                    <div className='AgentSettings__fieldError'>
                        <AlertCircleOutlineIcon size={14}/>
                        <span>
                            {attempt.error_message || formatMessage({
                                id: 'agent_harness.provider_auth.failed_generic',
                                defaultMessage: 'Sign-in failed. Try again.',
                            })}
                        </span>
                    </div>
                    {attempt.error_code === 'verification_failed' && (
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            disabled={probing}
                            onClick={onProbeProviders}
                        >
                            <RefreshIcon size={13}/>
                            <FormattedMessage
                                id='agent_harness.provider_action.check_again'
                                defaultMessage='Check again'
                            />
                        </button>
                    )}
                </div>
            );
        }
        return null;
    };

    const renderUpstreamApiKeyForm = () => {
        const isAntigravity = provider.driver_kind === 'antigravity';
        const currentUpstream = authUpstreams.find((u) => u.id === selectedUpstream);
        const upstreamLabel = currentUpstream?.display_name || (isAntigravity ? authUpstreams[0].display_name : 'OpenRouter');
        return (
            <form
                className='AgentSettings__authForm'
                onSubmit={(e) => handleSubmitApiKey(e, 'upstream_api_key')}
                data-testid={isAntigravity ? 'agent-provider-antigravity-upstream-form' : 'agent-provider-opencode-form'}
            >
                <div className='AgentSettings__authFieldRow'>
                    <label
                        className='AgentSettings__fieldLabel'
                        htmlFor={`oc-upstream-${provider.id}`}
                    >
                        {isAntigravity ? (
                            <FormattedMessage
                                id='agent_harness.provider_auth.antigravity_key_type'
                                defaultMessage='API key type'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.provider_auth.upstream_provider'
                                defaultMessage='Upstream provider'
                            />
                        )}
                    </label>
                    <select
                        id={`oc-upstream-${provider.id}`}
                        className='form-control'
                        value={selectedUpstream}
                        onChange={(e) => {
                            setSelectedUpstream(e.target.value);
                            setLocalError(null);
                            if (apiKeyInputRef.current) {
                                apiKeyInputRef.current.value = '';
                            }
                        }}
                        disabled={busy || isSigningIn}
                        data-testid={isAntigravity ? 'agent-provider-antigravity-upstream-select' : 'agent-provider-opencode-upstream-select'}
                    >
                        {authUpstreams.map((u) => (
                            <option
                                key={u.id}
                                value={u.id}
                            >
                                {u.configured ? `${u.display_name} (${formatMessage({id: 'agent_harness.provider_auth.connected_paren', defaultMessage: 'Connected'})})` : u.display_name}
                            </option>
                        ))}
                    </select>
                </div>
                <div className='AgentSettings__authFieldRow'>
                    <label
                        className='AgentSettings__fieldLabel'
                        htmlFor={`oc-key-${provider.id}`}
                    >
                        {isAntigravity ? (
                            upstreamLabel
                        ) : (
                            <FormattedMessage
                                id='agent_harness.provider_auth.upstream_api_key_label'
                                defaultMessage='{upstream} API key'
                                values={{upstream: upstreamLabel}}
                            />
                        )}
                    </label>
                    <div className='AgentSettings__inlineKeyFields'>
                        <input
                            ref={apiKeyInputRef}
                            id={`oc-key-${provider.id}`}
                            type='password'
                            className='form-control'
                            defaultValue=''
                            onChange={() => setLocalError(null)}
                            placeholder={formatMessage({
                                id: 'agent_harness.provider_auth.paste_api_key',
                                defaultMessage: 'Paste API key',
                            })}
                            autoComplete='off'
                            spellCheck={false}
                            disabled={busy || isSigningIn}
                            data-testid={isAntigravity ? 'agent-provider-antigravity-key-input' : 'agent-provider-opencode-key-input'}
                        />
                        <button
                            type='submit'
                            className='btn btn-primary btn-sm'
                            disabled={busy || isSigningIn || !runnerOnline}
                            data-testid={isAntigravity ? 'agent-provider-antigravity-save' : 'agent-provider-opencode-save'}
                        >
                            <FormattedMessage
                                id='agent_harness.provider_setup.save_and_check'
                                defaultMessage='Save and check'
                            />
                        </button>
                    </div>
                </div>
                <p className='AgentSettings__helperText'>
                    {isAntigravity ? (
                        <FormattedMessage
                            id='agent_harness.provider_auth.antigravity_store_note'
                            defaultMessage='Verified against Antigravity and saved write-only in your workspace credentials.'
                        />
                    ) : (
                        <FormattedMessage
                            id='agent_harness.provider_auth.opencode_store_note'
                            defaultMessage='Saved write-only in your workspace OpenCode credentials without restarting active sessions.'
                        />
                    )}
                </p>
            </form>
        );
    };

    // --- CONNECTED VIEW (details + sign out + OpenCode add another connection) ---
    if (isConnected) {
        const configuredUpstreams = authUpstreams.filter((u) => u.configured);
        let credentialSourceLabel: React.ReactNode = (
            <FormattedMessage
                id='agent_harness.provider.managed_by_workspace'
                defaultMessage='Managed by your workspace'
            />
        );
        if (authSource === 'managed_store') {
            credentialSourceLabel = (
                <FormattedMessage
                    id='agent_harness.provider_auth.source_managed_store'
                    defaultMessage='Configured in workspace'
                />
            );
        } else if (authSource === 'external') {
            credentialSourceLabel = (
                <FormattedMessage
                    id='agent_harness.provider_auth.source_external'
                    defaultMessage='Managed by external OpenCode server'
                />
            );
        }

        return (
            <div
                className='AgentSettings__authConnectedSection'
                data-testid={`agent-provider-connected-auth-${provider.driver_kind}`}
            >
                <div className='AgentSettings__detailRow'>
                    <span className='AgentSettings__detailLabel'>
                        <FormattedMessage
                            id='agent_harness.provider.credential_source'
                            defaultMessage='Credentials'
                        />
                    </span>
                    <span className='AgentSettings__detailValue'>
                        {credentialSourceLabel}
                    </span>
                </div>

                {provider.driver_kind === 'opencode' && configuredUpstreams.length > 0 && (
                    <div className='AgentSettings__upstreamList'>
                        {configuredUpstreams.map((u) => (
                            <div
                                key={u.id}
                                className='AgentSettings__upstreamRow'
                            >
                                <span className='AgentSettings__chip AgentSettings__chip--default'>
                                    {u.display_name}
                                </span>
                                {u.managed && canSignOut && runnerOnline && secureTransport ? (
                                    <RemoveAccessButton
                                        target={u.display_name}
                                        className='btn btn-tertiary btn-xs'
                                        disabled={signingOutKey !== null || isSigningIn}
                                        onConfirm={() => handleSignOut(u.id)}
                                        aria-label={formatMessage({
                                            id: 'agent_harness.provider_auth.remove_upstream_aria',
                                            defaultMessage: 'Remove {upstream}',
                                        }, {upstream: u.display_name})}
                                        data-testid={`agent-provider-opencode-remove-${u.id}`}
                                    >
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.remove'
                                            defaultMessage='Remove'
                                        />
                                    </RemoveAccessButton>
                                ) : (
                                    <span className='AgentSettings__mutedText'>
                                        <FormattedMessage
                                            id='agent_harness.provider.managed_by_workspace'
                                            defaultMessage='Managed by your workspace'
                                        />
                                    </span>
                                )}
                            </div>
                        ))}
                    </div>
                )}

                {provider.driver_kind === 'opencode' && advertisedMethods.includes('upstream_api_key') && runnerOnline && secureTransport && (
                    <div className='AgentSettings__connectedActions'>
                        {showAddAnotherOpenCode ? (
                            <div className='AgentSettings__addAnotherBox'>
                                {renderUpstreamApiKeyForm()}
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs'
                                    onClick={() => {
                                        clearSensitiveDomInputs();
                                        setShowAddAnotherOpenCode(false);
                                    }}
                                >
                                    <FormattedMessage
                                        id='agent_harness.modal.cancel'
                                        defaultMessage='Cancel'
                                    />
                                </button>
                            </div>
                        ) : (
                            <button
                                type='button'
                                className='btn btn-tertiary btn-sm'
                                onClick={() => setShowAddAnotherOpenCode(true)}
                                data-testid='agent-provider-opencode-add-another'
                            >
                                <KeyVariantIcon size={14}/>
                                <FormattedMessage
                                    id='agent_harness.provider_auth.add_another_connection'
                                    defaultMessage='Add another connection'
                                />
                            </button>
                        )}
                    </div>
                )}

                {provider.driver_kind !== 'opencode' && canSignOut && runnerOnline && secureTransport && (
                    <div className='AgentSettings__connectedActions'>
                        <RemoveAccessButton
                            target={displayName}
                            className='btn btn-tertiary btn-sm'
                            disabled={signingOutKey !== null || isSigningIn}
                            onConfirm={() => handleSignOut()}
                            data-testid={`agent-provider-signout-${provider.driver_kind}`}
                        >
                            <LogoutVariantIcon size={14}/>
                            {provider.driver_kind === 'claude' ? (
                                <FormattedMessage
                                    id='agent_harness.provider_auth.remove_key'
                                    defaultMessage='Remove key'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.provider_auth.sign_out'
                                    defaultMessage='Sign out'
                                />
                            )}
                        </RemoveAccessButton>
                    </div>
                )}

                {renderAttemptBanner()}
                {localError && (
                    <div
                        className='AgentSettings__fieldError'
                        role='alert'
                    >
                        {localError}
                    </div>
                )}
            </div>
        );
    }

    // --- NOT CONNECTED / SETUP VIEW ---
    if (provider.status === 'installing') {
        return (
            <div
                className='AgentSettings__setupPanel'
                data-testid={`agent-provider-installing-${provider.driver_kind}`}
            >
                <div className='AgentSettings__authStatus'>
                    <RefreshIcon
                        size={14}
                        className='AgentSettings__spin'
                    />
                    <span>
                        <FormattedMessage
                            id='agent_harness.provider_state.installing'
                            defaultMessage='Installing…'
                        />
                    </span>
                </div>
                <p className='AgentSettings__setupText'>
                    <FormattedMessage
                        id='agent_harness.provider_setup.installing_desc'
                        defaultMessage='{provider} is being installed in your workspace. It will be ready to sign in once installation completes.'
                        values={{provider: displayName}}
                    />
                </p>
                <div className='AgentSettings__setupFooter'>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-sm'
                        disabled={probing}
                        onClick={onProbeProviders}
                    >
                        <RefreshIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.provider_action.check_again'
                            defaultMessage='Check again'
                        />
                    </button>
                </div>
            </div>
        );
    }

    if (provider.driver_kind === 'opencode' && authSource === 'external') {
        return (
            <div className='AgentSettings__setupPanel'>
                <p className='AgentSettings__setupText'>
                    <FormattedMessage
                        id='agent_harness.provider_auth.external_opencode_note'
                        defaultMessage='This workspace connects to an externally managed OpenCode server. Configure model provider credentials on that OpenCode server, then check again.'
                    />
                </p>
                <div className='AgentSettings__setupFooter'>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-sm'
                        disabled={probing}
                        onClick={onProbeProviders}
                    >
                        <RefreshIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.provider_action.check_again'
                            defaultMessage='Check again'
                        />
                    </button>
                </div>
            </div>
        );
    }

    // Gate interactive credential entry over plain HTTP before collecting keys or callbacks (P1-6)
    if (!secureTransport) {
        return (
            <div
                className='AgentSettings__setupPanel'
                data-testid={`agent-provider-https-gate-${provider.driver_kind}`}
            >
                <p
                    className='AgentSettings__setupText'
                    role='alert'
                >
                    <FormattedMessage
                        id='agent_harness.provider_auth.https_required_notice'
                        defaultMessage='Sign-in requires HTTPS. Ask your administrator for the secure Bettermost address.'
                    />
                </p>
                {setupCommand && <AdminInstructions>{renderTerminalFallback()}</AdminInstructions>}
            </div>
        );
    }

    // Old runner without interactive auth methods -> clean Phase 1 terminal fallback
    if (!hasInteractiveAuth) {
        return (
            <div className='AgentSettings__setupPanel'>
                {setupCommand && <AdminInstructions>{renderTerminalFallback()}</AdminInstructions>}
            </div>
        );
    }

    // Runner supports browser sign-in, but workspace is currently sleeping/offline -> prompt to wake it
    if (!runnerOnline) {
        return (
            <div
                className='AgentSettings__setupPanel'
                data-testid={`agent-provider-runner-offline-${provider.driver_kind}`}
            >
                <div className='AgentSettings__authStartBox'>
                    <p className='AgentSettings__setupText'>
                        <FormattedMessage
                            id='agent_harness.provider_auth.runner_offline_notice'
                            defaultMessage='Your workspace is currently sleeping. Wake it to sign in with {provider} in your browser.'
                            values={{provider: displayName}}
                        />
                    </p>
                    {onWakeWorkspace && (
                        <button
                            type='button'
                            className='btn btn-primary btn-sm'
                            disabled={waking}
                            onClick={onWakeWorkspace}
                            data-testid={`agent-provider-wake-btn-${provider.driver_kind}`}
                        >
                            {waking ? (
                                <FormattedMessage
                                    id='agent_harness.modal.waking_btn'
                                    defaultMessage='Waking workspace…'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.modal.wake'
                                    defaultMessage='Wake workspace'
                                />
                            )}
                        </button>
                    )}
                </div>
                {setupCommand && (
                    <div className='AgentSettings__terminalToggle'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            onClick={() => setShowTerminalFallback((prev) => !prev)}
                            aria-expanded={showTerminalFallback}
                        >
                            <FormattedMessage
                                id='agent_harness.provider_auth.use_terminal_instead'
                                defaultMessage='Or sign in from terminal'
                            />
                        </button>
                        {showTerminalFallback && renderTerminalFallback()}
                    </div>
                )}
            </div>
        );
    }

    // Build method tabs for multi-method providers (Codex, Antigravity) with full WAI-ARIA tablist keyboard navigation (P2-7)
    const allMethods: Array<{id: AuthModeTab; label: string}> = [];
    if (provider.driver_kind === 'codex') {
        if (advertisedMethods.includes('device_code')) {
            allMethods.push({
                id: 'device_code',
                label: formatMessage({id: 'agent_harness.provider_auth.tab_device', defaultMessage: 'Device sign-in'}),
            });
        }
        if (advertisedMethods.includes('browser_callback')) {
            allMethods.push({
                id: 'browser_callback',
                label: formatMessage({id: 'agent_harness.provider_auth.tab_callback', defaultMessage: 'Browser callback'}),
            });
        }
        if (advertisedMethods.includes('api_key')) {
            allMethods.push({
                id: 'api_key',
                label: formatMessage({id: 'agent_harness.provider_auth.tab_apikey', defaultMessage: 'API key'}),
            });
        }
        allMethods.push({
            id: 'terminal',
            label: formatMessage({id: 'agent_harness.provider_auth.tab_terminal', defaultMessage: 'Terminal'}),
        });
    } else if (provider.driver_kind === 'antigravity') {
        if (advertisedMethods.includes('browser_callback')) {
            allMethods.push({
                id: 'browser_callback',
                label: formatMessage({id: 'agent_harness.provider_auth.tab_google', defaultMessage: 'Google sign-in'}),
            });
        }
        if (advertisedMethods.includes('upstream_api_key')) {
            allMethods.push({
                id: 'upstream_api_key',
                label: formatMessage({id: 'agent_harness.provider_auth.tab_apikey', defaultMessage: 'API key'}),
            });
        }
    }

    // Keep advanced methods directly accessible when they are the only option
    // or when a sign-in attempt that used one of them has been resumed.
    const primaryMethods = allMethods.filter(({id}) => id === 'device_code' || id === 'browser_callback');
    const hasOtherMethods = primaryMethods.length > 0 && primaryMethods.length < allMethods.length;
    const usingOtherMethod = !primaryMethods.some(({id}) => id === activeTab);
    const expanded = showOtherMethods || usingOtherMethod;
    const methodTabs = hasOtherMethods && !expanded ? primaryMethods : allMethods;

    const selectAuthTab = (nextTab: AuthModeTab) => {
        if (isSigningIn && attempt?.method !== nextTab) {
            return;
        }
        clearSensitiveDomInputs();
        setActiveTab(nextTab);
        setLocalError(null);
        if (attempt && isTerminalAttemptState(attempt.state)) {
            setAttempt(null);
        }
    };

    const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
        if (methodTabs.length <= 1 || isSigningIn) {
            return;
        }
        let nextIdx: number | null = null;
        if (e.key === 'ArrowRight') {
            nextIdx = (idx + 1) % methodTabs.length;
        } else if (e.key === 'ArrowLeft') {
            nextIdx = ((idx - 1) + methodTabs.length) % methodTabs.length;
        } else if (e.key === 'Home') {
            nextIdx = 0;
        } else if (e.key === 'End') {
            nextIdx = methodTabs.length - 1;
        }
        if (nextIdx !== null) {
            e.preventDefault();
            const targetTab = methodTabs[nextIdx];
            selectAuthTab(targetTab.id);
            tabRefs.current[targetTab.id]?.focus();
        }
    };

    const activeTabButtonId = `agent-auth-tab-${provider.id}-${activeTab}`;
    const activeTabPanelId = `agent-auth-panel-${provider.id}-${activeTab}`;
    const isAntigravity = provider.driver_kind === 'antigravity';
    let callbackInputPlaceholder = 'http://127.0.0.1:1455/auth/callback?...';
    if (isAntigravity) {
        callbackInputPlaceholder = '4/0A…';
    } else if (attempt?.callback_prefix) {
        callbackInputPlaceholder = `${attempt.callback_prefix}?code=...&state=...`;
    }

    return (
        <div
            className='AgentSettings__authPanel'
            data-testid={`agent-provider-auth-panel-${provider.driver_kind}`}
        >
            {allMethods.length > 0 && (
                <div
                    className='AgentSettings__authMethodTabs'
                    role='tablist'
                    aria-label={formatMessage({
                        id: 'agent_harness.provider_auth.methods_label',
                        defaultMessage: 'Sign-in methods',
                    })}
                >
                    {methodTabs.map((t, idx) => {
                        const isSelected = activeTab === t.id;
                        return (
                            <button
                                key={t.id}
                                ref={(el) => {
                                    tabRefs.current[t.id] = el;
                                }}
                                id={`agent-auth-tab-${provider.id}-${t.id}`}
                                type='button'
                                role='tab'
                                aria-selected={isSelected}
                                aria-controls={`agent-auth-panel-${provider.id}-${t.id}`}
                                tabIndex={isSelected ? 0 : -1}
                                className={classNames('AgentSettings__authMethodTab', {
                                    'AgentSettings__authMethodTab--active': isSelected,
                                })}
                                disabled={isSigningIn && attempt?.method !== t.id}
                                onClick={() => selectAuthTab(t.id)}
                                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                                data-testid={`agent-provider-auth-tab-${t.id}`}
                            >
                                {t.label}
                            </button>
                        );
                    })}
                </div>
            )}

            {hasOtherMethods && (
                <button
                    type='button'
                    className='AgentSettings__otherMethods'
                    aria-expanded={expanded}
                    disabled={busy || isSigningIn}
                    onClick={() => {
                        if (usingOtherMethod) {
                            selectAuthTab(primaryMethods[0].id);
                        }
                        setShowOtherMethods(!expanded);
                    }}
                >
                    {expanded ? (
                        <FormattedMessage
                            id='agent_harness.provider_auth.hide_other_methods'
                            defaultMessage='Hide other sign-in methods'
                        />
                    ) : (
                        <FormattedMessage
                            id='agent_harness.provider_auth.other_methods'
                            defaultMessage='Other sign-in methods'
                        />
                    )}
                </button>
            )}

            {/* CODEX DEVICE CODE */}
            {provider.driver_kind === 'codex' && activeTab === 'device_code' && (
                <div
                    id={activeTabPanelId}
                    role='tabpanel'
                    aria-labelledby={activeTabButtonId}
                    className='AgentSettings__authFlow'
                >
                    {attempt?.method === 'device_code' && attempt.state === 'awaiting_device_code' && attempt.user_code ? (
                        <div
                            className='AgentSettings__deviceBox'
                            data-testid='agent-provider-device-challenge'
                        >
                            <ol className='AgentSettings__authSteps'>
                                <li>
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.device_step1'
                                        defaultMessage='Open the sign-in page in a new tab and sign in with your ChatGPT account.'
                                    />
                                    <div className='AgentSettings__authActionRow'>
                                        {attempt.verification_uri && (
                                            // eslint-disable-next-line @mattermost/use-external-link
                                            <a
                                                href={attempt.verification_uri}
                                                target='_blank'
                                                rel='noopener noreferrer'
                                                className='btn btn-primary btn-sm'
                                                data-testid='agent-provider-device-open-link'
                                            >
                                                <OpenInNewIcon size={14}/>
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.open_signin_page'
                                                    defaultMessage='Open sign-in page'
                                                />
                                            </a>
                                        )}
                                        {attempt.verification_uri && (
                                            <button
                                                type='button'
                                                className='btn btn-tertiary btn-sm'
                                                onClick={() => onCopyText(`uri-${attempt.attempt_id}`, attempt.verification_uri || '')}
                                            >
                                                <ContentCopyIcon size={13}/>
                                                {copiedKey === `uri-${attempt.attempt_id}` ? (
                                                    <FormattedMessage
                                                        id='agent_harness.modal.copied_short'
                                                        defaultMessage='Copied'
                                                    />
                                                ) : (
                                                    <FormattedMessage
                                                        id='agent_harness.provider_auth.copy_signin_link'
                                                        defaultMessage='Copy sign-in link'
                                                    />
                                                )}
                                            </button>
                                        )}
                                    </div>
                                </li>
                                <li>
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.device_step2'
                                        defaultMessage='Enter this one-time code:'
                                    />
                                    <div className='AgentSettings__deviceCodeRow'>
                                        <code
                                            className='AgentSettings__deviceCode'
                                            data-testid='agent-provider-device-code'
                                        >
                                            {attempt.user_code}
                                        </code>
                                        <button
                                            type='button'
                                            className='btn btn-tertiary btn-sm'
                                            onClick={() => onCopyText(`code-${attempt.attempt_id}`, attempt.user_code || '')}
                                            data-testid='agent-provider-copy-device-code'
                                        >
                                            <ContentCopyIcon size={14}/>
                                            {copiedKey === `code-${attempt.attempt_id}` ? (
                                                <FormattedMessage
                                                    id='agent_harness.modal.copied_short'
                                                    defaultMessage='Copied'
                                                />
                                            ) : (
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.copy_code'
                                                    defaultMessage='Copy code'
                                                />
                                            )}
                                        </button>
                                    </div>
                                </li>
                            </ol>
                            <div className='AgentSettings__authPendingFooter'>
                                <span className='AgentSettings__authPendingLabel'>
                                    <RefreshIcon
                                        size={13}
                                        className='AgentSettings__spin'
                                    />
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.waiting_for_signin'
                                        defaultMessage='Waiting for sign-in…'
                                    />
                                    {attempt.expires_at ? ` (${formatRemainingCountdown(attempt.expires_at, nowMs)})` : ''}
                                </span>
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs'
                                    disabled={busy}
                                    onClick={handleCancelAttempt}
                                    data-testid='agent-provider-auth-cancel'
                                >
                                    <FormattedMessage
                                        id='agent_harness.modal.cancel'
                                        defaultMessage='Cancel'
                                    />
                                </button>
                            </div>
                        </div>
                    ) : (
                        <div className='AgentSettings__authStartBox'>
                            <p className='AgentSettings__setupText'>
                                <FormattedMessage
                                    id='agent_harness.provider_auth.codex_device_desc'
                                    defaultMessage='Use a one-time code to sign in to your ChatGPT account. Do not share the code with anyone.'
                                />
                            </p>
                            <button
                                type='button'
                                className='btn btn-primary btn-sm'
                                disabled={busy || isSigningIn}
                                onClick={() => handleStartMethod('device_code')}
                                data-testid='agent-provider-codex-device-start'
                            >
                                <FormattedMessage
                                    id='agent_harness.provider_auth.signin_with_chatgpt'
                                    defaultMessage='Sign in with ChatGPT'
                                />
                            </button>
                        </div>
                    )}
                </div>
            )}

            {/* CODEX OR ANTIGRAVITY BROWSER CALLBACK PASTE */}
            {(provider.driver_kind === 'codex' || isAntigravity) && activeTab === 'browser_callback' && (
                <div
                    id={activeTabPanelId}
                    role='tabpanel'
                    aria-labelledby={activeTabButtonId}
                    className='AgentSettings__authFlow'
                >
                    {attempt?.method === 'browser_callback' && attempt.state === 'awaiting_callback' && attempt.authorize_url ? (
                        <form
                            className='AgentSettings__callbackBox'
                            onSubmit={handleSubmitCallback}
                            data-testid='agent-provider-callback-challenge'
                        >
                            <ol className='AgentSettings__authSteps'>
                                <li>
                                    <strong>
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.cb_step1_title'
                                            defaultMessage='Open sign-in page'
                                        />
                                    </strong>
                                    {' — '}
                                    {isAntigravity ? (
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.antigravity_cb_step1_body'
                                            defaultMessage='Sign in with your Google account in the new tab. Keep Agent Settings open.'
                                        />
                                    ) : (
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.cb_step1_body'
                                            defaultMessage='Sign in to {provider} in the new tab. Keep Agent Settings open.'
                                            values={{provider: displayName}}
                                        />
                                    )}
                                    <div className='AgentSettings__authActionRow'>
                                        {/* eslint-disable-next-line @mattermost/use-external-link */}
                                        <a
                                            href={attempt.authorize_url}
                                            target='_blank'
                                            rel='noopener noreferrer'
                                            className='btn btn-primary btn-sm'
                                            data-testid='agent-provider-callback-open-link'
                                        >
                                            <OpenInNewIcon size={14}/>
                                            <FormattedMessage
                                                id='agent_harness.provider_auth.open_signin_page'
                                                defaultMessage='Open sign-in page'
                                            />
                                        </a>
                                        <button
                                            type='button'
                                            className='btn btn-tertiary btn-sm'
                                            onClick={() => onCopyText(`authurl-${attempt.attempt_id}`, attempt.authorize_url || '')}
                                        >
                                            <ContentCopyIcon size={13}/>
                                            {copiedKey === `authurl-${attempt.attempt_id}` ? (
                                                <FormattedMessage
                                                    id='agent_harness.modal.copied_short'
                                                    defaultMessage='Copied'
                                                />
                                            ) : (
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.copy_signin_link'
                                                    defaultMessage='Copy sign-in link'
                                                />
                                            )}
                                        </button>
                                    </div>
                                </li>
                                <li>
                                    <strong>
                                        {isAntigravity ? (
                                            <FormattedMessage
                                                id='agent_harness.provider_auth.antigravity_cb_step2_title'
                                                defaultMessage='Copy the code or URL'
                                            />
                                        ) : (
                                            <FormattedMessage
                                                id='agent_harness.provider_auth.cb_step2_title'
                                                defaultMessage='Copy the return address'
                                            />
                                        )}
                                    </strong>
                                    {' — '}
                                    {isAntigravity ? (
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.antigravity_cb_step2_body'
                                            defaultMessage='After signing in with Google, copy the authorization code or the full URL from the Antigravity page.'
                                        />
                                    ) : (
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.cb_step2_body'
                                            defaultMessage='After signing in, your browser may say it can’t reach localhost. That’s expected when your workspace runs on another machine. Copy the entire address from the browser’s address bar.'
                                        />
                                    )}
                                </li>
                                <li>
                                    <strong>
                                        <FormattedMessage
                                            id='agent_harness.provider_auth.cb_step3_title'
                                            defaultMessage='Finish in Bettermost'
                                        />
                                    </strong>
                                    <div className='AgentSettings__authFieldRow'>
                                        <label
                                            className='AgentSettings__fieldLabel'
                                            htmlFor={`cb-input-${provider.id}`}
                                        >
                                            {isAntigravity ? (
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.antigravity_paste_label'
                                                    defaultMessage='Paste the code or the full URL from the Antigravity page'
                                                />
                                            ) : (
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.return_address_label'
                                                    defaultMessage='Return address'
                                                />
                                            )}
                                        </label>
                                        <div className='AgentSettings__inlineKeyFields'>
                                            <input
                                                ref={callbackUrlInputRef}
                                                id={`cb-input-${provider.id}`}
                                                type='text'
                                                className='form-control'
                                                defaultValue=''
                                                onChange={() => setLocalError(null)}
                                                placeholder={callbackInputPlaceholder}
                                                autoComplete='off'
                                                spellCheck={false}
                                                disabled={busy}
                                                data-testid='agent-provider-callback-input'
                                            />
                                            <button
                                                type='submit'
                                                className='btn btn-primary btn-sm'
                                                disabled={busy}
                                                data-testid='agent-provider-callback-submit'
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.finish_signin'
                                                    defaultMessage='Finish sign-in'
                                                />
                                            </button>
                                        </div>
                                        {attempt.error_message && (
                                            <div
                                                className='AgentSettings__fieldError'
                                                role='alert'
                                                data-testid='agent-provider-callback-error'
                                            >
                                                {attempt.error_message}
                                            </div>
                                        )}
                                        <p className='AgentSettings__helperText'>
                                            {isAntigravity ? (
                                                <FormattedMessage
                                                    id='agent_harness.provider_auth.antigravity_paste_helper'
                                                    defaultMessage='Paste either the authorization code or the full redirect URL. Keep it private.'
                                                />
                                            ) : (
                                                <>
                                                    <FormattedMessage
                                                        id='agent_harness.provider_auth.return_address_helper'
                                                        defaultMessage='Paste the address here. It contains a one-time sign-in code. Keep it private.'
                                                    />
                                                    {attempt.callback_prefix ? ` (${attempt.callback_prefix})` : ''}
                                                </>
                                            )}
                                        </p>
                                    </div>
                                </li>
                            </ol>
                            <div className='AgentSettings__authPendingFooter'>
                                <span className='AgentSettings__authPendingLabel'>
                                    {attempt.expires_at ? formatMessage({
                                        id: 'agent_harness.provider_auth.expires_in',
                                        defaultMessage: 'Expires in {time}',
                                    }, {time: formatRemainingCountdown(attempt.expires_at, nowMs)}) : ''}
                                </span>
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs'
                                    disabled={busy}
                                    onClick={handleCancelAttempt}
                                    data-testid='agent-provider-auth-cancel'
                                >
                                    <FormattedMessage
                                        id='agent_harness.modal.cancel'
                                        defaultMessage='Cancel'
                                    />
                                </button>
                            </div>
                        </form>
                    ) : (
                        <div className='AgentSettings__authStartBox'>
                            <p className='AgentSettings__setupText'>
                                {isAntigravity ? (
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.antigravity_callback_desc'
                                        defaultMessage='Sign in with your personal Google account to use Antigravity in this workspace.'
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.codex_callback_desc'
                                        defaultMessage='Sign in via browser and paste the localhost return address if your workspace runs remotely.'
                                    />
                                )}
                            </p>
                            <button
                                type='button'
                                className='btn btn-primary btn-sm'
                                disabled={busy || isSigningIn}
                                onClick={() => handleStartMethod('browser_callback')}
                                data-testid={isAntigravity ? 'agent-provider-antigravity-callback-start' : 'agent-provider-codex-callback-start'}
                            >
                                {isAntigravity ? (
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.signin_with_google'
                                        defaultMessage='Sign in with Google'
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.provider_auth.start_browser_signin'
                                        defaultMessage='Start browser sign-in'
                                    />
                                )}
                            </button>
                        </div>
                    )}
                </div>
            )}

            {/* CODEX OR CLAUDE API KEY */}
            {((provider.driver_kind === 'codex' && activeTab === 'api_key') || provider.driver_kind === 'claude') && (
                <div
                    id={provider.driver_kind === 'codex' ? activeTabPanelId : undefined}
                    role={provider.driver_kind === 'codex' ? 'tabpanel' : undefined}
                    aria-labelledby={provider.driver_kind === 'codex' ? activeTabButtonId : undefined}
                    className='AgentSettings__authFlow'
                >
                    <form
                        className='AgentSettings__authForm'
                        onSubmit={(e) => handleSubmitApiKey(e, 'api_key')}
                        data-testid={`agent-provider-apikey-form-${provider.driver_kind}`}
                    >
                        <label
                            className='AgentSettings__fieldLabel'
                            htmlFor={`apikey-${provider.id}`}
                        >
                            {provider.driver_kind === 'claude' ? (
                                <FormattedMessage
                                    id='agent_harness.provider_auth.claude_api_key_label'
                                    defaultMessage='Anthropic API key'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.provider_auth.openai_api_key_label'
                                    defaultMessage='OpenAI API key'
                                />
                            )}
                        </label>
                        <div className='AgentSettings__inlineKeyFields'>
                            <input
                                ref={apiKeyInputRef}
                                id={`apikey-${provider.id}`}
                                type='password'
                                className='form-control'
                                defaultValue=''
                                onChange={() => setLocalError(null)}
                                placeholder={provider.driver_kind === 'claude' ? 'sk-ant-...' : 'sk-...'}
                                autoComplete='off'
                                spellCheck={false}
                                disabled={busy || isSigningIn}
                                data-testid={`agent-provider-key-input-${provider.driver_kind}`}
                            />
                            <button
                                type='submit'
                                className='btn btn-primary btn-sm'
                                disabled={busy || isSigningIn}
                                data-testid={`agent-provider-key-save-${provider.driver_kind}`}
                            >
                                <FormattedMessage
                                    id='agent_harness.provider_setup.save_and_check'
                                    defaultMessage='Save and check'
                                />
                            </button>
                        </div>
                        <p className='AgentSettings__helperText'>
                            {provider.driver_kind === 'claude' ? (
                                <FormattedMessage
                                    id='agent_harness.provider_auth.claude_key_note'
                                    defaultMessage='Verified against Anthropic before saving write-only in your workspace Claude config directory.'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.provider_auth.codex_key_note'
                                    defaultMessage='Passed securely via stdin to codex login. Never stored in chat history or logs.'
                                />
                            )}
                        </p>
                    </form>
                    {provider.driver_kind === 'claude' && setupCommand && (
                        <div className='AgentSettings__terminalToggle'>
                            <button
                                type='button'
                                className='btn btn-tertiary btn-xs'
                                onClick={() => setShowTerminalFallback((prev) => !prev)}
                                aria-expanded={showTerminalFallback}
                            >
                                <FormattedMessage
                                    id='agent_harness.provider_auth.use_terminal_instead'
                                    defaultMessage='Or sign in from terminal'
                                />
                            </button>
                            {showTerminalFallback && renderTerminalFallback()}
                        </div>
                    )}
                </div>
            )}

            {/* OPENCODE OR ANTIGRAVITY UPSTREAM API KEY CONNECTION */}
            {(provider.driver_kind === 'opencode' || isAntigravity) && activeTab === 'upstream_api_key' && (
                <div
                    id={isAntigravity ? activeTabPanelId : undefined}
                    role={isAntigravity ? 'tabpanel' : undefined}
                    aria-labelledby={isAntigravity ? activeTabButtonId : undefined}
                    className='AgentSettings__authFlow'
                >
                    {renderUpstreamApiKeyForm()}
                    {setupCommand && (
                        <div className='AgentSettings__terminalToggle'>
                            <button
                                type='button'
                                className='btn btn-tertiary btn-xs'
                                onClick={() => setShowTerminalFallback((prev) => !prev)}
                                aria-expanded={showTerminalFallback}
                            >
                                <FormattedMessage
                                    id='agent_harness.provider_auth.use_terminal_instead'
                                    defaultMessage='Or sign in from terminal'
                                />
                            </button>
                            {showTerminalFallback && renderTerminalFallback()}
                        </div>
                    )}
                </div>
            )}

            {/* CODEX TERMINAL TAB */}
            {provider.driver_kind === 'codex' && activeTab === 'terminal' && (
                <div
                    id={activeTabPanelId}
                    role='tabpanel'
                    aria-labelledby={activeTabButtonId}
                >
                    {renderTerminalFallback()}
                </div>
            )}

            {provider.driver_kind !== 'opencode' && canSignOut && runnerOnline && secureTransport && (
                <div className='AgentSettings__connectedActions'>
                    <RemoveAccessButton
                        target={displayName}
                        className='btn btn-tertiary btn-sm'
                        disabled={signingOutKey !== null || isSigningIn}
                        onConfirm={() => handleSignOut()}
                        data-testid={`agent-provider-signout-${provider.driver_kind}`}
                    >
                        <LogoutVariantIcon size={14}/>
                        {provider.driver_kind === 'claude' ? (
                            <FormattedMessage
                                id='agent_harness.provider_auth.remove_key'
                                defaultMessage='Remove key'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.provider_auth.sign_out'
                                defaultMessage='Sign out'
                            />
                        )}
                    </RemoveAccessButton>
                </div>
            )}

            {renderAttemptBanner()}
            {localError && (
                <div
                    className='AgentSettings__fieldError'
                    role='alert'
                >
                    {localError}
                </div>
            )}
        </div>
    );
};

export default ProviderAuthPanel;
