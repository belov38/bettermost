// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, type IntlShape, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {
    AlertCircleOutlineIcon,
    AlertOutlineIcon,
    CheckCircleOutlineIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ContentCopyIcon,
    HelpCircleOutlineIcon,
    KeyVariantIcon,
    MinusCircleOutlineIcon,
    PauseIcon,
    PlayOutlineIcon,
    RefreshIcon,
    SettingsOutlineIcon,
    TrashCanOutlineIcon,
} from '@mattermost/compass-icons/components';
import {GenericModal} from '@mattermost/components';
import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentSettingsModalIntent,
    AgentSettingsModalTab,
} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {
    deleteHarnessEnvironment,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessSecretKeys,
    probeHarnessProviders,
    recreateHarnessEnvironment,
    suspendHarnessEnvironment,
    syncHarnessSecrets,
    wakeHarnessEnvironment,
} from 'actions/agent_harness';
import {
    areAgentProvidersLoaded,
    getAgentEnvironment,
    getAgentProviders,
    getAgentProvidersError,
    getAgentProvidersProbedAt,
    getAgentSecretKeys,
    getAgentSecretTemplates,
    getAgentSharedEnvKeys,
    isAgentSecretsSupported,
} from 'selectors/views/agent_harness';

import {
    getProviderEligibility,
    getProviderPrimarySecretKey,
    getProviderSetupCommand,
    isEnvironmentOffline,
    isManagedProvisioner,
    type ProviderEligibilityReason,
} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';

import type {DispatchFunc} from 'types/store';

import {AdminInstructions, RemoveAccessButton} from './connection_controls';
import ProviderAuthPanel, {isHttpsOrigin} from './provider_auth_panel';
import ProviderUsageLimits from './provider_usage_limits';
import SecretTemplatesSection from './secret_templates_section';
import './agent_environment_modal.scss';

export type AgentSettingsContentProps = {
    initialTab?: AgentSettingsModalTab;
    focusProviderId?: string;
    intent?: AgentSettingsModalIntent;
    embedded?: boolean;
};

export type Props = AgentSettingsContentProps & {
    onExited: () => void;
};

const SECRET_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const PROBE_FALLBACK_FETCH_MS = 2500;
const PROBE_TIMEOUT_MS = 10000;

const OPENCODE_UPSTREAMS: Array<{label: string; envKey: string}> = [
    {label: 'OpenRouter', envKey: 'OPENROUTER_API_KEY'},
    {label: 'OpenAI', envKey: 'OPENAI_API_KEY'},
    {label: 'Anthropic', envKey: 'ANTHROPIC_API_KEY'},
    {label: 'Google Gemini', envKey: 'GEMINI_API_KEY'},
    {label: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY'},
];

function formatRelativeTime(ms: number, intl: IntlShape): string {
    const minutes = Math.floor(Math.max(0, Date.now() - ms) / 60000);
    if (minutes < 1) {
        return intl.formatRelativeTime(0, 'second', {numeric: 'auto'});
    }
    if (minutes < 60) {
        return intl.formatRelativeTime(-minutes, 'minute');
    }
    if (minutes < 1440) {
        return intl.formatRelativeTime(-Math.floor(minutes / 60), 'hour');
    }
    return intl.formatRelativeTime(-Math.floor(minutes / 1440), 'day');
}

function summarizeProviderModels(provider: AgentProviderInstance): {
    text: string | null;
    isDefaultFallback: boolean;
} {
    const models = provider.models ?? [];
    if (models.length === 0) {
        const elig = getProviderEligibility(provider);
        if (elig.eligible) {
            return {text: null, isDefaultFallback: true};
        }
        return {text: null, isDefaultFallback: false};
    }
    const sorted = [...models].sort((a, b) => (b.is_default ? 1 : 0) - (a.is_default ? 1 : 0));
    const shown = sorted.slice(0, 2).map((m) => m.display_name || m.id);
    const extra = sorted.length - shown.length;
    if (extra > 0) {
        return {text: `${shown.join(' · ')} +${extra}`, isDefaultFallback: false};
    }
    return {text: shown.join(' · '), isDefaultFallback: false};
}

function getWorkspaceStatusLabel(status: string, {formatMessage}: IntlShape): string {
    switch (status) {
    case 'ready':
        return formatMessage({id: 'agent_harness.workspace.connected', defaultMessage: 'Connected', description: 'The workspace is ready for tasks'});
    case 'suspended':
        return formatMessage({id: 'agent_harness.workspace.suspended', defaultMessage: 'Suspended', description: 'The workspace is paused'});
    case 'waking':
        return formatMessage({id: 'agent_harness.workspace.waking', defaultMessage: 'Waking…', description: 'A paused agent workspace is resuming'});
    case 'provisioning':
        return formatMessage({id: 'agent_harness.workspace.preparing', defaultMessage: 'Preparing…', description: 'The workspace is being created'});
    case 'degraded':
        return formatMessage({id: 'agent_harness.workspace.offline', defaultMessage: 'Disconnected', description: 'The workspace lost its connection'});
    case 'error':
        return formatMessage({id: 'agent_harness.provider_state.error', defaultMessage: 'Error'});
    default:
        return formatMessage({id: 'agent_harness.provider_state.unknown', defaultMessage: 'Status unknown'});
    }
}

export const AgentSettingsContent: React.FC<AgentSettingsContentProps> = ({
    initialTab = 'providers',
    focusProviderId,
    intent = 'details',
    embedded = false,
}) => {
    const dispatch = useDispatch<DispatchFunc>();
    const intl = useIntl();
    const {formatMessage} = intl;

    const environment = useSelector(getAgentEnvironment);
    const providers = useSelector(getAgentProviders);
    const providersLoaded = useSelector(areAgentProvidersLoaded);
    const providersError = useSelector(getAgentProvidersError);
    const providersProbedAt = useSelector(getAgentProvidersProbedAt);
    const secretKeys = useSelector(getAgentSecretKeys);
    const secretsSupported = useSelector(isAgentSecretsSupported);
    const secretTemplates = useSelector(getAgentSecretTemplates);
    const sharedEnvKeys = useSelector(getAgentSharedEnvKeys);
    const templateKeys = useMemo(() => new Set(secretTemplates.map((t) => t.key)), [secretTemplates]);
    const customSecretKeys = useMemo(() => secretKeys.filter((k) => !templateKeys.has(k)), [secretKeys, templateKeys]);

    const [activeTab, setActiveTab] = useState<AgentSettingsModalTab>(initialTab);
    const [providersInitialLoading, setProvidersInitialLoading] = useState(!providersLoaded);
    const [workspaceLoading, setWorkspaceLoading] = useState(!environment);
    const [workspaceError, setWorkspaceError] = useState<string | null>(null);
    const [secretsLoading, setSecretsLoading] = useState(false);
    const [secretsError, setSecretsError] = useState<string | null>(null);

    const [expandedProviderId, setExpandedProviderId] = useState<string | null>(focusProviderId ?? null);
    const [signingInProviders, setSigningInProviders] = useState<Record<string, boolean>>({});
    const [probing, setProbing] = useState(false);
    const [probeBaselineTs, setProbeBaselineTs] = useState<number>(0);
    const [probeError, setProbeError] = useState<string | null>(null);

    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [confirmAction, setConfirmAction] = useState<'recreate' | 'delete' | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    // Inline API key form per expanded provider card (write-only, cleared immediately on submit)
    const [inlineKeyValue, setInlineKeyValue] = useState('');
    const [inlineKeyUpstream, setInlineKeyUpstream] = useState('OPENROUTER_API_KEY');
    const [inlineKeyError, setInlineKeyError] = useState<string | null>(null);

    // Workspace tab collapsible advanced sections
    const [technicalOpen, setTechnicalOpen] = useState(false);
    const [advancedSecretsOpen, setAdvancedSecretsOpen] = useState(false);
    const [newSecretKey, setNewSecretKey] = useState('');
    const [newSecretValue, setNewSecretValue] = useState('');
    const [secretFormError, setSecretFormError] = useState<string | null>(null);

    const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
    const tabRefs = useRef<Record<AgentSettingsModalTab, HTMLButtonElement | null>>({
        providers: null,
        workspace: null,
    });
    const missingNoticeRef = useRef<HTMLDivElement | null>(null);
    const deepLinkAppliedRef = useRef(false);
    const probingRef = useRef(false);
    const probeAttemptIdRef = useRef(0);
    const probeFallbackTimerRef = useRef<number | null>(null);
    const prevProviderStatusRef = useRef<Record<string, string>>({});
    const probeTimeoutTimerRef = useRef<number | null>(null);

    const clearProbeTimers = useCallback(() => {
        if (probeFallbackTimerRef.current !== null) {
            window.clearTimeout(probeFallbackTimerRef.current);
            probeFallbackTimerRef.current = null;
        }
        if (probeTimeoutTimerRef.current !== null) {
            window.clearTimeout(probeTimeoutTimerRef.current);
            probeTimeoutTimerRef.current = null;
        }
    }, []);

    useEffect(() => {
        return () => {
            clearProbeTimers();
        };
    }, [clearProbeTimers]);

    const loadProviders = useCallback(async () => {
        setProvidersInitialLoading(true);
        await dispatch(fetchHarnessProviders());
        setProvidersInitialLoading(false);
    }, [dispatch]);

    const loadSecrets = useCallback(async () => {
        setSecretsLoading(true);
        setSecretsError(null);
        const secRes = await dispatch(fetchHarnessSecretKeys());
        if (secRes.error) {
            setSecretsError((secRes.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.secrets.load_error',
                defaultMessage: 'Couldn’t load workspace secrets.',
            }));
        }
        setSecretsLoading(false);
    }, [dispatch, formatMessage]);

    const loadWorkspace = useCallback(async () => {
        setWorkspaceLoading(true);
        setWorkspaceError(null);
        setSecretsLoading(true);
        setSecretsError(null);
        const [envRes, secRes] = await Promise.all([
            dispatch(fetchHarnessEnvironment()),
            dispatch(fetchHarnessSecretKeys()),
        ]);
        if (envRes.error) {
            setWorkspaceError((envRes.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.modal.load_error',
                defaultMessage: 'Failed to load workspace details.',
            }));
        }
        if (secRes.error) {
            setSecretsError((secRes.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.secrets.load_error',
                defaultMessage: 'Couldn’t load workspace secrets.',
            }));
        }
        setSecretsLoading(false);
        setWorkspaceLoading(false);
    }, [dispatch, formatMessage]);

    // Load Providers and Workspace independently so a Workspace/Secrets error never blanks Providers.
    useEffect(() => {
        loadProviders();
        loadWorkspace();
    }, [loadProviders, loadWorkspace]);

    // Complete probing state only when a real fresh probe result arrives (WS providers.probed or changed server update_at).
    useEffect(() => {
        if (probing && providersProbedAt > probeBaselineTs) {
            probingRef.current = false;
            clearProbeTimers();
            setProbing(false);
            setProbeError(null);
            setLiveAnnouncement(formatMessage({
                id: 'agent_harness.providers.status_refreshed',
                defaultMessage: 'Provider status refreshed.',
            }));
        }
    }, [probing, providersProbedAt, probeBaselineTs, clearProbeTimers, formatMessage]);

    // Deep-link handling: scroll target card into view, expand it, and focus its first interactive control (or card fallback).
    const focusedProviderMissing = Boolean(
        focusProviderId &&
        providersLoaded &&
        !providers.some((p) => p.id === focusProviderId),
    );

    useEffect(() => {
        if (deepLinkAppliedRef.current || !focusProviderId || !providersLoaded || activeTab !== 'providers') {
            return;
        }
        deepLinkAppliedRef.current = true;
        if (focusedProviderMissing) {
            missingNoticeRef.current?.focus();
            return;
        }
        setExpandedProviderId(focusProviderId);
        window.requestAnimationFrame(() => {
            const cardEl = cardRefs.current[focusProviderId];
            if (!cardEl) {
                return;
            }
            if (typeof cardEl.scrollIntoView === 'function') {
                cardEl.scrollIntoView({block: 'nearest'});
            }
            const panel = cardEl.querySelector<HTMLElement>('.AgentSettings__cardPanel');
            const panelTarget = panel?.querySelector<HTMLElement>(
                intent === 'connect' ?
                    'input:not(:disabled), button:not(:disabled)' :
                    'button:not(:disabled), input:not(:disabled)',
            );
            const cardAction = cardEl.querySelector<HTMLElement>('.AgentSettings__cardAction:not(:disabled)');
            (panelTarget ?? cardAction ?? cardEl).focus();
        });
    }, [focusProviderId, providersLoaded, focusedProviderMissing, activeTab, intent]);

    // Reset inline key draft whenever expanded card switches.
    useEffect(() => {
        setInlineKeyValue('');
        setInlineKeyError(null);
    }, [expandedProviderId, activeTab, inlineKeyUpstream]);

    useEffect(() => {
        if (activeTab !== 'workspace') {
            setConfirmAction(null);
            setTechnicalOpen(false);
            setAdvancedSecretsOpen(false);
        }
        if (!advancedSecretsOpen || activeTab !== 'workspace') {
            setNewSecretValue('');
        }
    }, [activeTab, advancedSecretsOpen]);

    const handleCopyText = useCallback(async (key: string, text: string) => {
        let copied = false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                copied = true;
            } catch {
                copied = false;
            }
        }
        if (!copied && typeof document !== 'undefined' && typeof document.execCommand === 'function') {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                copied = document.execCommand('copy');
                document.body.removeChild(ta);
            } catch {
                copied = false;
            }
        }
        if (copied) {
            setCopiedKey(key);
            setLiveAnnouncement(formatMessage({
                id: 'agent_harness.modal.copied',
                defaultMessage: 'Copied to clipboard.',
            }));
            window.setTimeout(() => {
                setCopiedKey((prev) => (prev === key ? null : prev));
            }, 1800);
        } else {
            setLiveAnnouncement(formatMessage({
                id: 'agent_harness.modal.copy_failed',
                defaultMessage: 'Couldn’t copy automatically. Select and copy the text manually.',
            }));
        }
    }, [formatMessage]);

    const handleProbeProviders = useCallback(async () => {
        if (probingRef.current) {
            return;
        }
        clearProbeTimers();
        const attemptId = ++probeAttemptIdRef.current;
        const baseline = providersProbedAt;
        probingRef.current = true;
        setProbeBaselineTs(baseline);
        setProbing(true);
        setProbeError(null);
        setLiveAnnouncement(formatMessage({
            id: 'agent_harness.providers.checking_announcement',
            defaultMessage: 'Checking providers…',
        }));

        const res = await dispatch(probeHarnessProviders());
        if (!probingRef.current || probeAttemptIdRef.current !== attemptId) {
            // A WS providers.probed event already completed this attempt before the HTTP ack returned.
            return;
        }
        if (res.error) {
            probingRef.current = false;
            setProbing(false);
            setProbeError((res.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.providers.refresh_failed',
                defaultMessage: 'Couldn’t refresh status.',
            }));
            return;
        }

        // Bounded fallback refetch if WS providers.probed doesn't arrive quickly.
        probeFallbackTimerRef.current = window.setTimeout(() => {
            probeFallbackTimerRef.current = null;
            if (probingRef.current && probeAttemptIdRef.current === attemptId) {
                dispatch(fetchHarnessProviders());
            }
        }, PROBE_FALLBACK_FETCH_MS);

        probeTimeoutTimerRef.current = window.setTimeout(() => {
            probeTimeoutTimerRef.current = null;
            if (probingRef.current && probeAttemptIdRef.current === attemptId) {
                probingRef.current = false;
                setProbing(false);
                setProbeError(formatMessage({
                    id: 'agent_harness.providers.refresh_failed',
                    defaultMessage: 'Couldn’t refresh status.',
                }));
            }
        }, PROBE_TIMEOUT_MS);
    }, [clearProbeTimers, providersProbedAt, dispatch, formatMessage]);

    // Announce automatic transitions into or out of 'installing' while the modal is open.
    useEffect(() => {
        const prev = prevProviderStatusRef.current;
        const next: Record<string, string> = {};
        const transitions: string[] = [];
        for (const prov of providers) {
            const key = prov.id || prov.driver_kind;
            next[key] = prov.status;
            const oldStatus = prev[key];
            if (oldStatus && oldStatus !== prov.status && (oldStatus === 'installing' || prov.status === 'installing')) {
                const displayName = prov.display_name || getAgentDriverDisplayName(prov.driver_kind);
                const elig = getProviderEligibility(prov);
                let stateText = formatMessage({id: 'agent_harness.provider_state.installing', defaultMessage: 'Installing…'});
                if (elig.eligible) {
                    stateText = formatMessage({id: 'agent_harness.provider_state.connected', defaultMessage: 'Connected'});
                } else if (elig.reason === 'unauthenticated') {
                    stateText = formatMessage({id: 'agent_harness.provider_state.not_signed_in', defaultMessage: 'Not signed in'});
                } else if (elig.reason === 'error' || elig.reason === 'auth_error') {
                    stateText = formatMessage({id: 'agent_harness.provider_state.error', defaultMessage: 'Error'});
                } else if (elig.reason === 'unavailable') {
                    stateText = formatMessage({id: 'agent_harness.provider_state.unavailable', defaultMessage: 'Unavailable'});
                }
                transitions.push(`${displayName}: ${stateText}`);
            }
        }
        prevProviderStatusRef.current = next;
        if (transitions.length > 0 && !probingRef.current) {
            setLiveAnnouncement(transitions.join('. '));
        }
    }, [providers, formatMessage]);

    const runWorkspaceAction = useCallback(async (
        name: string,
        fn: () => Promise<{error?: unknown}>,
        successMsg?: string,
    ) => {
        setBusyAction(name);
        setActionError(null);
        setConfirmAction(null);
        const res = await fn();
        setBusyAction(null);
        if (res.error) {
            setActionError((res.error as {message?: string})?.message || formatMessage({
                id: 'agent_harness.modal.action_error',
                defaultMessage: 'Operation failed. Please try again.',
            }));
            return false;
        }
        if (successMsg) {
            setLiveAnnouncement(successMsg);
        }
        return true;
    }, [formatMessage]);

    const handleWake = () => {
        runWorkspaceAction(
            'wake',
            () => dispatch(wakeHarnessEnvironment()),
            formatMessage({id: 'agent_harness.modal.waking', defaultMessage: 'Workspace wake requested.'}),
        );
    };

    const handleSuspend = () => {
        runWorkspaceAction(
            'suspend',
            () => dispatch(suspendHarnessEnvironment(false)),
            formatMessage({id: 'agent_harness.modal.suspended', defaultMessage: 'Workspace suspended.'}),
        );
    };

    const handleRecreate = async () => {
        const ok = await runWorkspaceAction(
            'recreate',
            () => dispatch(recreateHarnessEnvironment()),
            formatMessage({id: 'agent_harness.modal.recreated', defaultMessage: 'Workspace recreated.'}),
        );
        if (ok) {
            dispatch(fetchHarnessProviders());
            loadSecrets();
        }
    };

    const handleDelete = () => {
        runWorkspaceAction(
            'delete',
            () => dispatch(deleteHarnessEnvironment()),
            formatMessage({id: 'agent_harness.modal.deleted', defaultMessage: 'Workspace deleted.'}),
        );
    };

    const handleSaveInlineKey = async (e: React.FormEvent, driverKind: AgentDriverKind) => {
        e.preventDefault();
        const trimmed = inlineKeyValue.trim();
        if (!trimmed) {
            setInlineKeyError(formatMessage({
                id: 'agent_harness.providers.empty_api_key',
                defaultMessage: 'API key cannot be empty.',
            }));
            return;
        }
        const envKey = driverKind === 'opencode' ? inlineKeyUpstream : getProviderPrimarySecretKey(driverKind);
        setInlineKeyError(null);
        const ok = await runWorkspaceAction(
            `inline-key-${driverKind}`,
            () => dispatch(syncHarnessSecrets({[envKey]: trimmed}, [])),
            formatMessage({
                id: 'agent_harness.providers.key_saved',
                defaultMessage: 'API key saved. Checking connection…',
            }),
        );
        if (ok) {
            setInlineKeyValue('');
            handleProbeProviders();
        }
    };

    const handleSaveSecret = async (e: React.FormEvent) => {
        e.preventDefault();
        const key = newSecretKey.trim().toUpperCase();
        if (!SECRET_KEY_RE.test(key)) {
            setSecretFormError(formatMessage({
                id: 'agent_harness.secrets.invalid_key',
                defaultMessage: 'Secret key must use uppercase letters, numbers, and underscores (e.g. OPENAI_API_KEY).',
            }));
            return;
        }
        if (sharedEnvKeys.includes(key)) {
            setSecretFormError(formatMessage({
                id: 'agent_harness.secrets.shared_key',
                defaultMessage: 'Your administrator manages {key} for every workspace, so it cannot be set here.',
            }, {key}));
            return;
        }
        if (!newSecretValue) {
            setSecretFormError(formatMessage({
                id: 'agent_harness.secrets.empty_value',
                defaultMessage: 'Secret value cannot be empty.',
            }));
            return;
        }
        setSecretFormError(null);
        const ok = await runWorkspaceAction(
            'secret-save',
            () => dispatch(syncHarnessSecrets({[key]: newSecretValue}, [])),
            formatMessage({id: 'agent_harness.secrets.saved', defaultMessage: 'Workspace secret saved.'}),
        );
        if (ok) {
            setNewSecretKey('');
            setNewSecretValue('');
        }
    };

    const handleSaveTemplateSecrets = (set: Record<string, string>) => runWorkspaceAction(
        'secret-templates-save',
        () => dispatch(syncHarnessSecrets(set, [])),
        formatMessage({id: 'agent_harness.secret_templates.saved', defaultMessage: 'Credentials saved.'}),
    );

    const handleDeleteSecret = (key: string) => {
        runWorkspaceAction(
            `secret-del-${key}`,
            () => dispatch(syncHarnessSecrets({}, [key])),
            formatMessage({id: 'agent_harness.secrets.deleted', defaultMessage: 'Workspace secret removed.'}),
        );
    };

    const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        const orderedTabs: AgentSettingsModalTab[] = ['providers', 'workspace'];
        const currentIdx = orderedTabs.indexOf(activeTab);
        let nextIdx = -1;
        if (e.key === 'ArrowRight') {
            nextIdx = (currentIdx + 1) % orderedTabs.length;
        } else if (e.key === 'ArrowLeft') {
            nextIdx = ((currentIdx - 1) + orderedTabs.length) % orderedTabs.length;
        } else if (e.key === 'Home') {
            nextIdx = 0;
        } else if (e.key === 'End') {
            nextIdx = orderedTabs.length - 1;
        }
        if (nextIdx >= 0) {
            e.preventDefault();
            const nextTab = orderedTabs[nextIdx];
            setActiveTab(nextTab);
            tabRefs.current[nextTab]?.focus();
        }
    };

    const workspaceOffline = isEnvironmentOffline(environment);
    const managedWorkspace = isManagedProvisioner(environment?.provisioner_kind);
    const canSaveManagedKey = managedWorkspace && secretsSupported;

    const sortedProviders = useMemo(() => [...providers].sort((a, b) => (
        Number(getProviderEligibility(b).eligible) - Number(getProviderEligibility(a).eligible)
    )), [providers]);

    const handleSigningInChange = useCallback((providerId: string, active: boolean) => {
        setSigningInProviders((prev) => {
            if (Boolean(prev[providerId]) === active) {
                return prev;
            }
            const next = {...prev};
            if (active) {
                next[providerId] = true;
            } else {
                delete next[providerId];
            }
            return next;
        });
    }, []);

    const handleRefreshProvidersList = useCallback(() => {
        dispatch(fetchHarnessProviders());
    }, [dispatch]);

    // Track card-level active sign-in attempts even while a card is collapsed (P2-5)
    useEffect(() => {
        if (!isHttpsOrigin() || workspaceOffline || providers.length === 0) {
            return undefined;
        }
        let canceled = false;
        const interactiveProviders = providers.filter(
            (p) => p.enabled && p.status !== 'installing' && p.status !== 'unavailable' && (p.capabilities?.auth_methods ?? []).some((m) => m !== 'sign_out'),
        );
        if (interactiveProviders.length === 0) {
            return undefined;
        }
        Promise.all(
            interactiveProviders.map(async (p) => {
                try {
                    const active = await Client4.getActiveHarnessProviderAuth(p.id);
                    const isActive = Boolean(
                        active &&
                        active.method !== 'sign_out' &&
                        active.state !== 'succeeded' &&
                        active.state !== 'failed' &&
                        active.state !== 'canceled' &&
                        active.state !== 'expired',
                    );
                    return [p.id, isActive ? 'active' : 'inactive'] as const;
                } catch (err) {
                    const status = (err as {status_code?: number; status?: number} | null)?.status_code ??
                        (err as {status?: number} | null)?.status;
                    const definitive = status === 400 || status === 401 || status === 403 || status === 404 || status === 409;

                    // Preserve previous badge state on transient errors during provider-list refresh (Round-4 P2-2)
                    return [p.id, definitive ? 'inactive' : 'keep'] as const;
                }
            }),
        ).then((results) => {
            if (canceled) {
                return;
            }
            setSigningInProviders((prev) => {
                const next = {...prev};
                for (const [id, outcome] of results) {
                    if (outcome === 'active') {
                        next[id] = true;
                    } else if (outcome === 'inactive') {
                        delete next[id];
                    }
                }
                return next;
            });
        }).catch(() => {});
        return () => {
            canceled = true;
        };
    }, [providers, workspaceOffline]);

    // Continue tracking active attempts while a card is collapsed so expired/failed badges clear promptly (P2-5)
    const collapsedSigningInIds = useMemo(
        () => Object.keys(signingInProviders).filter((id) => signingInProviders[id] && id !== expandedProviderId),
        [signingInProviders, expandedProviderId],
    );

    useEffect(() => {
        if (!isHttpsOrigin() || workspaceOffline || collapsedSigningInIds.length === 0) {
            return undefined;
        }
        let canceled = false;
        const pollCollapsed = async () => {
            const results = await Promise.all(
                collapsedSigningInIds.map(async (id) => {
                    try {
                        const active = await Client4.getActiveHarnessProviderAuth(id);
                        const stillActive = Boolean(
                            active &&
                            active.method !== 'sign_out' &&
                            active.state !== 'succeeded' &&
                            active.state !== 'failed' &&
                            active.state !== 'canceled' &&
                            active.state !== 'expired',
                        );
                        return [id, stillActive] as const;
                    } catch (err) {
                        const status = (err as {status_code?: number; status?: number} | null)?.status_code ??
                            (err as {status?: number} | null)?.status;
                        const definitive = status === 400 || status === 401 || status === 403 || status === 404 || status === 409;

                        // Keep provider in the polling set on transient network/5xx errors; only clear on definitive response (Round-3 P2)
                        return [id, !definitive] as const;
                    }
                }),
            );
            if (canceled) {
                return;
            }
            let anyCleared = false;
            setSigningInProviders((prev) => {
                const next = {...prev};
                for (const [id, stillActive] of results) {
                    if (!stillActive && next[id]) {
                        delete next[id];
                        anyCleared = true;
                    }
                }
                return anyCleared ? next : prev;
            });
            if (anyCleared) {
                dispatch(fetchHarnessProviders());
            }
        };
        const timer = setInterval(() => {
            pollCollapsed();
        }, 2500);
        return () => {
            canceled = true;
            clearInterval(timer);
        };
    }, [collapsedSigningInIds, workspaceOffline, dispatch]);

    const getProviderCardMeta = (prov: AgentProviderInstance, reason: ProviderEligibilityReason) => {
        const displayName = prov.display_name || getAgentDriverDisplayName(prov.driver_kind);
        if (signingInProviders[prov.id]) {
            return {
                badgeTone: 'warning' as const,
                badgeIcon: (
                    <RefreshIcon
                        size={14}
                        className='AgentSettings__spin'
                    />
                ),
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.signing_in', defaultMessage: 'Signing in…'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.details', defaultMessage: 'Details'}),
                actionPrimary: false,
                disabledByAdmin: false,
            };
        }
        if (reason === 'eligible') {
            const isCredentialFree = prov.auth_status === 'unknown' && prov.capabilities?.auth_required === false;
            return {
                badgeTone: 'connected' as const,
                badgeIcon: <CheckCircleOutlineIcon size={14}/>,
                badgeLabel: isCredentialFree ?
                    formatMessage({id: 'agent_harness.provider_state.ready', defaultMessage: 'Ready'}) :
                    formatMessage({id: 'agent_harness.provider_state.connected', defaultMessage: 'Connected'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.details', defaultMessage: 'Details'}),
                actionPrimary: false,
                disabledByAdmin: false,
            };
        }
        switch (reason) {
        case 'disabled':
            return {
                badgeTone: 'muted' as const,
                badgeIcon: <MinusCircleOutlineIcon size={14}/>,
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.disabled', defaultMessage: 'Disabled by administrator'}),
                actionLabel: null,
                actionPrimary: false,
                disabledByAdmin: true,
            };
        case 'unauthenticated': {
            const methods = prov.capabilities?.auth_methods ?? [];
            const isApiKeyOnly =
                prov.driver_kind === 'claude' &&
                (methods.includes('api_key') || canSaveManagedKey) &&
                !methods.includes('device_code') &&
                !methods.includes('browser_callback');
            const isOpenCodeConnect = prov.driver_kind === 'opencode';
            let actionLabel = formatMessage({id: 'agent_harness.provider_action.sign_in', defaultMessage: 'Sign in'});
            if (!methods.some((method) => method !== 'sign_out') && !canSaveManagedKey) {
                actionLabel = formatMessage({
                    id: 'agent_harness.provider_action.setup',
                    defaultMessage: 'How to connect',
                    description: 'Connection instructions when no in-app sign-in methods are available',
                });
            } else if (isApiKeyOnly) {
                actionLabel = formatMessage({id: 'agent_harness.provider_action.add_api_key', defaultMessage: 'Add API key'});
            } else if (isOpenCodeConnect) {
                actionLabel = formatMessage({id: 'agent_harness.provider_action.add_connection', defaultMessage: 'Add connection'});
            }
            return {
                badgeTone: 'warning' as const,
                badgeIcon: <AlertOutlineIcon size={14}/>,
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.not_signed_in', defaultMessage: 'Not signed in'}),
                actionLabel,
                actionPrimary: true,
                disabledByAdmin: false,
            };
        }
        case 'no_models':
            return {
                badgeTone: 'warning' as const,
                badgeIcon: <AlertOutlineIcon size={14}/>,
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.no_models', defaultMessage: 'No models available'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.add_connection', defaultMessage: 'Add connection'}),
                actionPrimary: true,
                disabledByAdmin: false,
            };
        case 'installing':
            return {
                badgeTone: 'warning' as const,
                badgeIcon: (
                    <RefreshIcon
                        size={14}
                        className='AgentSettings__spin'
                    />
                ),
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.installing', defaultMessage: 'Installing…'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.details', defaultMessage: 'Details'}),
                actionPrimary: false,
                disabledByAdmin: false,
                detailMessage: formatMessage({
                    id: 'agent_harness.provider_detail.installing',
                    defaultMessage: '{provider} is being installed in your workspace. This takes a moment on first start.',
                }, {provider: displayName}),
            };
        case 'unavailable':
            return {
                badgeTone: 'muted' as const,
                badgeIcon: <MinusCircleOutlineIcon size={14}/>,
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.unavailable', defaultMessage: 'Unavailable'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.details', defaultMessage: 'Details'}),
                actionPrimary: false,
                disabledByAdmin: false,
                detailMessage: formatMessage({
                    id: 'agent_harness.provider_detail.not_installed',
                    defaultMessage: '{provider} isn’t installed on this runner.',
                }, {provider: displayName}),
            };
        case 'error':
        case 'auth_error':
            return {
                badgeTone: 'error' as const,
                badgeIcon: <AlertCircleOutlineIcon size={14}/>,
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.error', defaultMessage: 'Error'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.try_again', defaultMessage: 'Try again'}),
                actionPrimary: false,
                disabledByAdmin: false,
                detailMessage: formatMessage({
                    id: 'agent_harness.provider_detail.auth_check_failed',
                    defaultMessage: 'Couldn’t check the {provider} account on this workspace.',
                }, {provider: displayName}),
            };
        default:
            return {
                badgeTone: 'muted' as const,
                badgeIcon: <HelpCircleOutlineIcon size={14}/>,
                badgeLabel: formatMessage({id: 'agent_harness.provider_state.unknown', defaultMessage: 'Status unknown'}),
                actionLabel: formatMessage({id: 'agent_harness.provider_action.check_again', defaultMessage: 'Check again'}),
                actionPrimary: false,
                disabledByAdmin: false,
            };
        }
    };

    const renderProviderCard = (prov: AgentProviderInstance) => {
        const displayName = prov.display_name || getAgentDriverDisplayName(prov.driver_kind);
        const eligibility = getProviderEligibility(prov);
        const meta = getProviderCardMeta(prov, eligibility.reason);
        const isExpanded = expandedProviderId === prov.id && !meta.disabledByAdmin;
        const modelSummary = eligibility.eligible ? summarizeProviderModels(prov) : {text: null, isDefaultFallback: false};
        const setupCmd = getProviderSetupCommand(prov.driver_kind, prov.capabilities?.auth_env);
        const primarySecretKey = getProviderPrimarySecretKey(prov.driver_kind);
        const hasManagedKey = primarySecretKey ? secretKeys.includes(primarySecretKey) : false;

        const handleCardAction = () => {
            if (meta.disabledByAdmin) {
                return;
            }
            setExpandedProviderId((prev) => (prev === prov.id ? null : prov.id));
        };

        let checkBtnLabel: React.ReactNode = (
            <FormattedMessage
                id='agent_harness.provider_setup.finished_check'
                defaultMessage='I’ve finished — check connection'
            />
        );
        if (probing) {
            checkBtnLabel = (
                <FormattedMessage
                    id='agent_harness.providers.checking'
                    defaultMessage='Checking…'
                />
            );
        } else if (eligibility.reason === 'unavailable' || eligibility.reason === 'installing') {
            checkBtnLabel = (
                <FormattedMessage
                    id='agent_harness.provider_action.check_again'
                    defaultMessage='Check again'
                />
            );
        }

        const hasInteractiveAuthPanel =
            eligibility.reason !== 'unavailable' &&
            eligibility.reason !== 'installing' &&
            ((prov.capabilities?.auth_methods ?? []).some((m) => m !== 'sign_out') || prov.capabilities?.auth_source === 'external');
        const usesUnifiedAuthPanel =
            hasInteractiveAuthPanel ||
            (eligibility.eligible && Boolean((prov.capabilities?.auth_methods && prov.capabilities.auth_methods.length > 0) || prov.capabilities?.auth_source));

        const renderExpandedContent = () => {
            // Keep one stable ProviderAuthPanel instance across !eligible -> eligible transitions
            // so terminal messages like saved_unverified are never lost on inventory update (P1-2).
            if (usesUnifiedAuthPanel) {
                return (
                    <div className={eligibility.eligible ? 'AgentSettings__connectedPanel' : undefined}>
                        <ProviderAuthPanel
                            key={prov.id}
                            provider={prov}
                            displayName={displayName}
                            isConnected={eligibility.eligible}
                            runnerOnline={!workspaceOffline}
                            setupCommand={setupCmd}
                            workspaceRoot={environment?.workspace_root}
                            probing={probing}
                            copiedKey={copiedKey}
                            onCopyText={handleCopyText}
                            onProbeProviders={handleProbeProviders}
                            onRefreshProviders={handleRefreshProvidersList}
                            onAnnounce={setLiveAnnouncement}
                            onSigningInChange={handleSigningInChange}
                            onWakeWorkspace={handleWake}
                            waking={busyAction === 'wake'}
                        />
                        {eligibility.eligible && prov.version && (
                            <div className='AgentSettings__detailRow'>
                                <span className='AgentSettings__detailLabel'>
                                    <FormattedMessage
                                        id='agent_harness.provider.cli_version'
                                        defaultMessage='Version'
                                    />
                                </span>
                                <span className='AgentSettings__detailValue'>{prov.version}</span>
                            </div>
                        )}
                        {eligibility.eligible && prov.usage_limits && (
                            <ProviderUsageLimits
                                driverKind={prov.driver_kind}
                                usageLimits={prov.usage_limits}
                            />
                        )}
                        {eligibility.eligible && (
                            <div className='AgentSettings__modelsSection'>
                                <div className='AgentSettings__detailLabel'>
                                    <FormattedMessage
                                        id='agent_harness.provider.available_models'
                                        defaultMessage='Available models'
                                    />
                                </div>
                                {prov.models && prov.models.length > 0 ? (
                                    <div className='AgentSettings__modelList'>
                                        {prov.models.map((m) => (
                                            <span
                                                key={m.id}
                                                className={classNames('AgentSettings__chip', {
                                                    'AgentSettings__chip--default': Boolean(m.is_default),
                                                })}
                                            >
                                                {m.display_name || m.id}
                                                {m.is_default && (
                                                    <span className='AgentSettings__chipTag'>
                                                        <FormattedMessage
                                                            id='agent_harness.provider.default_tag'
                                                            defaultMessage='Default'
                                                        />
                                                    </span>
                                                )}
                                            </span>
                                        ))}
                                    </div>
                                ) : (
                                    <span className='AgentSettings__mutedText'>
                                        <FormattedMessage
                                            id='agent_harness.provider.uses_default'
                                            defaultMessage='Uses provider default'
                                        />
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                );
            }

            if (eligibility.eligible) {
                return (
                    <div className='AgentSettings__connectedPanel'>
                        <div className='AgentSettings__detailRow'>
                            <span className='AgentSettings__detailLabel'>
                                <FormattedMessage
                                    id='agent_harness.provider.credential_source'
                                    defaultMessage='Credentials'
                                />
                            </span>
                            <span className='AgentSettings__detailValue'>
                                {hasManagedKey ? (
                                    <FormattedMessage
                                        id='agent_harness.provider.managed_secret'
                                        defaultMessage='Workspace secret ({key})'
                                        values={{key: primarySecretKey}}
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.provider.managed_by_workspace'
                                        defaultMessage='Managed by your workspace'
                                    />
                                )}
                            </span>
                        </div>
                        {prov.version && (
                            <div className='AgentSettings__detailRow'>
                                <span className='AgentSettings__detailLabel'>
                                    <FormattedMessage
                                        id='agent_harness.provider.cli_version'
                                        defaultMessage='Version'
                                    />
                                </span>
                                <span className='AgentSettings__detailValue'>{prov.version}</span>
                            </div>
                        )}
                        {prov.usage_limits && (
                            <ProviderUsageLimits
                                driverKind={prov.driver_kind}
                                usageLimits={prov.usage_limits}
                            />
                        )}
                        <div className='AgentSettings__modelsSection'>
                            <div className='AgentSettings__detailLabel'>
                                <FormattedMessage
                                    id='agent_harness.provider.available_models'
                                    defaultMessage='Available models'
                                />
                            </div>
                            {prov.models && prov.models.length > 0 ? (
                                <div className='AgentSettings__modelList'>
                                    {prov.models.map((m) => (
                                        <span
                                            key={m.id}
                                            className={classNames('AgentSettings__chip', {
                                                'AgentSettings__chip--default': Boolean(m.is_default),
                                            })}
                                        >
                                            {m.display_name || m.id}
                                            {m.is_default && (
                                                <span className='AgentSettings__chipTag'>
                                                    <FormattedMessage
                                                        id='agent_harness.provider.default_tag'
                                                        defaultMessage='Default'
                                                    />
                                                </span>
                                            )}
                                        </span>
                                    ))}
                                </div>
                            ) : (
                                <span className='AgentSettings__mutedText'>
                                    <FormattedMessage
                                        id='agent_harness.provider.uses_default'
                                        defaultMessage='Uses provider default'
                                    />
                                </span>
                            )}
                        </div>
                    </div>
                );
            }

            if (eligibility.reason === 'installing') {
                return (
                    <div className='AgentSettings__setupPanel'>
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
                                onClick={handleProbeProviders}
                                data-testid={`agent-provider-check-btn-${prov.driver_kind}`}
                            >
                                <RefreshIcon size={14}/>
                                {checkBtnLabel}
                            </button>
                        </div>
                    </div>
                );
            }

            return (
                <div className='AgentSettings__setupPanel'>
                    {eligibility.reason === 'unavailable' ? (
                        <p className='AgentSettings__setupText'>
                            <FormattedMessage
                                id='agent_harness.provider_setup.unavailable_desc'
                                defaultMessage='{provider} wasn’t found on this workspace runner. Install the CLI in the runner environment, then check again.'
                                values={{provider: displayName}}
                            />
                        </p>
                    ) : (
                        <>
                            {canSaveManagedKey && (
                                <form
                                    className='AgentSettings__inlineKeyForm'
                                    onSubmit={(e) => handleSaveInlineKey(e, prov.driver_kind)}
                                >
                                    <div className='AgentSettings__setupSubhead'>
                                        {prov.driver_kind === 'opencode' ? (
                                            <FormattedMessage
                                                id='agent_harness.provider_setup.opencode_key_heading'
                                                defaultMessage='Connect an upstream provider'
                                            />
                                        ) : (
                                            <FormattedMessage
                                                id='agent_harness.provider_setup.api_key_heading'
                                                defaultMessage='Connect with an API key'
                                            />
                                        )}
                                    </div>
                                    <div className='AgentSettings__inlineKeyFields'>
                                        {prov.driver_kind === 'opencode' && (
                                            <select
                                                className='form-control'
                                                value={inlineKeyUpstream}
                                                onChange={(e) => setInlineKeyUpstream(e.target.value)}
                                                aria-label={formatMessage({
                                                    id: 'agent_harness.provider_setup.upstream_label',
                                                    defaultMessage: 'Upstream provider',
                                                })}
                                            >
                                                {OPENCODE_UPSTREAMS.map((u) => (
                                                    <option
                                                        key={u.envKey}
                                                        value={u.envKey}
                                                    >
                                                        {u.label}
                                                    </option>
                                                ))}
                                            </select>
                                        )}
                                        <input
                                            type='password'
                                            className='form-control'
                                            value={inlineKeyValue}
                                            onChange={(e) => setInlineKeyValue(e.target.value)}
                                            placeholder={formatMessage({
                                                id: 'agent_harness.provider_setup.api_key_placeholder',
                                                defaultMessage: 'Paste {key}',
                                            }, {
                                                key: prov.driver_kind === 'opencode' ? inlineKeyUpstream : primarySecretKey,
                                            })}
                                            aria-label={formatMessage({
                                                id: 'agent_harness.provider_setup.api_key_input',
                                                defaultMessage: '{provider} API key',
                                            }, {provider: displayName})}
                                            autoComplete='new-password'
                                            data-testid={`agent-provider-key-input-${prov.driver_kind}`}
                                        />
                                        <button
                                            type='submit'
                                            className='btn btn-primary btn-sm'
                                            disabled={busyAction !== null}
                                            data-testid={`agent-provider-key-save-${prov.driver_kind}`}
                                        >
                                            <FormattedMessage
                                                id='agent_harness.provider_setup.save_and_check'
                                                defaultMessage='Save and check'
                                            />
                                        </button>
                                    </div>
                                    {inlineKeyError && (
                                        <div
                                            className='AgentSettings__fieldError'
                                            role='alert'
                                        >
                                            {inlineKeyError}
                                        </div>
                                    )}
                                    <p className='AgentSettings__helperText'>
                                        <FormattedMessage
                                            id='agent_harness.provider_setup.secret_restart_note'
                                            defaultMessage='Stored write-only in workspace secrets. Updating secrets may briefly restart your workspace.'
                                        />
                                    </p>
                                </form>
                            )}

                            {!canSaveManagedKey && (
                                <p className='AgentSettings__setupText'>
                                    <FormattedMessage
                                        id='agent_harness.provider_setup.ask_admin'
                                        defaultMessage='Ask your administrator to connect {provider}. Once they finish, check the connection here.'
                                        description='Guidance for an account on an external workspace with no browser sign-in'
                                        values={{provider: displayName}}
                                    />
                                </p>
                            )}
                            {setupCmd && (
                                <AdminInstructions>
                                    <div className='AgentSettings__terminalBox'>
                                        <div className='AgentSettings__setupSubhead'>
                                            <FormattedMessage
                                                id='agent_harness.provider_setup.terminal_heading'
                                                defaultMessage='On the machine or container running this workspace, run:'
                                            />
                                        </div>
                                        <div className='AgentSettings__cmdRow'>
                                            <code className='AgentSettings__cmdCode'>{setupCmd}</code>
                                            <button
                                                type='button'
                                                className='btn btn-tertiary btn-xs'
                                                onClick={() => handleCopyText(`cmd-${prov.id}`, setupCmd)}
                                                data-testid={`agent-provider-copy-cmd-${prov.driver_kind}`}
                                            >
                                                <ContentCopyIcon size={13}/>
                                                {copiedKey === `cmd-${prov.id}` ? (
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
                                        {environment?.workspace_root && (
                                            <p className='AgentSettings__helperText'>
                                                <FormattedMessage
                                                    id='agent_harness.provider_setup.runner_home_hint'
                                                    defaultMessage='Run this as the workspace runner user ({workspace}).'
                                                    values={{workspace: environment.workspace_root}}
                                                />
                                            </p>
                                        )}
                                    </div>
                                </AdminInstructions>
                            )}
                        </>
                    )}

                    <div className='AgentSettings__setupFooter'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-sm'
                            disabled={probing}
                            onClick={handleProbeProviders}
                            data-testid={`agent-provider-check-btn-${prov.driver_kind}`}
                        >
                            <RefreshIcon size={14}/>
                            {checkBtnLabel}
                        </button>
                    </div>
                </div>
            );
        };

        return (
            <div
                key={prov.id || `${prov.driver_kind}-${prov.instance_key}`}
                ref={(el) => {
                    cardRefs.current[prov.id] = el;
                }}
                tabIndex={-1}
                className={classNames('AgentSettings__providerCard', {
                    'AgentSettings__providerCard--expanded': isExpanded,
                })}
                data-testid={`agent-provider-${prov.driver_kind}`}
                data-provider-id={prov.id}
            >
                <div className='AgentSettings__cardHeader'>
                    <div className='AgentSettings__cardIdentity'>
                        <AgentProviderIcon
                            driverKind={prov.driver_kind}
                            size={20}
                            className='AgentSettings__cardIcon'
                        />
                        <span
                            id={'agent-provider-name-' + prov.id}
                            className='AgentSettings__cardName'
                        >
                            {displayName}
                        </span>
                        <span
                            className={`AgentSettings__badge AgentSettings__badge--${meta.badgeTone}`}
                            data-testid={`agent-provider-badge-${prov.driver_kind}`}
                        >
                            <span
                                className='AgentSettings__badgeIcon'
                                aria-hidden='true'
                            >
                                {meta.badgeIcon}
                            </span>
                            <span>{meta.badgeLabel}</span>
                        </span>
                    </div>

                    {meta.actionLabel && (
                        <button
                            type='button'
                            className={classNames('AgentSettings__cardAction btn btn-sm', {
                                'btn-primary': meta.actionPrimary && !isExpanded,
                                'btn-tertiary': !meta.actionPrimary || isExpanded,
                            })}
                            aria-expanded={isExpanded}
                            aria-describedby={'agent-provider-name-' + prov.id}
                            onClick={handleCardAction}
                            data-testid={`agent-provider-action-${prov.driver_kind}`}
                        >
                            {isExpanded ? (
                                <FormattedMessage
                                    id='agent_harness.provider_action.close'
                                    defaultMessage='Close'
                                />
                            ) : meta.actionLabel}
                        </button>
                    )}
                </div>

                {(modelSummary.text || modelSummary.isDefaultFallback || meta.detailMessage) && (
                    <div className='AgentSettings__cardSummary'>
                        {modelSummary.text && <span>{modelSummary.text}</span>}
                        {modelSummary.isDefaultFallback && (
                            <FormattedMessage
                                id='agent_harness.provider.uses_default'
                                defaultMessage='Uses provider default'
                            />
                        )}
                        {!modelSummary.text && !modelSummary.isDefaultFallback && meta.detailMessage && (
                            <span>{meta.detailMessage}</span>
                        )}
                    </div>
                )}

                {eligibility.eligible && !isExpanded && prov.usage_limits && (prov.usage_limits.windows?.length ?? 0) > 0 && (
                    <ProviderUsageLimits
                        driverKind={prov.driver_kind}
                        usageLimits={prov.usage_limits}
                        compact={true}
                    />
                )}

                {isExpanded && (
                    <div
                        className='AgentSettings__cardPanel'
                        data-testid={`agent-provider-panel-${prov.driver_kind}`}
                    >
                        {renderExpandedContent()}
                    </div>
                )}
            </div>
        );
    };

    let destroyStorageConsequence = formatMessage({
        id: 'agent_harness.modal.confirm_delete_external',
        defaultMessage: 'Deleting removes this workspace record from Bettermost. Files on your external runner host are not deleted.',
    });
    let recreateStorageConsequence = formatMessage({
        id: 'agent_harness.modal.confirm_recreate_external',
        defaultMessage: 'Recreating removes this workspace record and creates a fresh workspace. Active runs will be interrupted.',
    });
    if (environment?.provisioner_kind === 'k8s') {
        destroyStorageConsequence = formatMessage({
            id: 'agent_harness.modal.confirm_delete_k8s',
            defaultMessage: 'Deleting permanently removes your Kubernetes pod, persistent volume claim (PVC), and stored workspace secrets.',
        });
        recreateStorageConsequence = formatMessage({
            id: 'agent_harness.modal.confirm_recreate_k8s',
            defaultMessage: 'Recreating permanently deletes your current Kubernetes pod, persistent volume claim (PVC), and stored workspace secrets before provisioning a fresh workspace. Active runs will be interrupted.',
        });
    } else if (environment?.provisioner_kind === 'docker') {
        destroyStorageConsequence = formatMessage({
            id: 'agent_harness.modal.confirm_delete_docker',
            defaultMessage: 'Deleting permanently removes your Docker container, workspace volume, and stored secrets.',
        });
        recreateStorageConsequence = formatMessage({
            id: 'agent_harness.modal.confirm_recreate_docker',
            defaultMessage: 'Recreating permanently removes your current Docker container, workspace volume, and stored secrets before provisioning a fresh workspace. Active runs will be interrupted.',
        });
    }

    const renderProvidersContent = () => {
        if (providersInitialLoading && sortedProviders.length === 0) {
            return (
                <div className='AgentEnvironmentModal__loading'>
                    <FormattedMessage
                        id='agent_harness.providers.loading'
                        defaultMessage='Checking providers…'
                    />
                </div>
            );
        }
        if (providersError && sortedProviders.length === 0) {
            return (
                <div className='AgentEnvironmentModal__empty'>
                    <p>{providersError}</p>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-sm'
                        onClick={loadProviders}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.retry'
                            defaultMessage='Retry'
                        />
                    </button>
                </div>
            );
        }
        if (sortedProviders.length === 0) {
            return (
                <div className='AgentEnvironmentModal__empty'>
                    <FormattedMessage
                        id='agent_harness.providers.empty'
                        defaultMessage='No providers reported yet. Make sure your workspace runner is connected and check providers.'
                    />
                </div>
            );
        }
        return (
            <div className='AgentSettings__providerList'>
                {sortedProviders.map(renderProviderCard)}
            </div>
        );
    };

    const renderSecretsList = () => {
        if (secretsLoading && customSecretKeys.length === 0) {
            return (
                <div className='AgentEnvironmentModal__loading'>
                    <FormattedMessage
                        id='agent_harness.secrets.loading'
                        defaultMessage='Loading workspace secrets…'
                    />
                </div>
            );
        }
        if (secretsError) {
            return (
                <div
                    className='AgentSettings__inlineBanner AgentSettings__inlineBanner--error'
                    role='alert'
                    data-testid='agent-secrets-error'
                >
                    <span>{secretsError}</span>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-xs'
                        onClick={loadSecrets}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.retry'
                            defaultMessage='Retry'
                        />
                    </button>
                </div>
            );
        }
        if (customSecretKeys.length === 0) {
            return (
                <div className='AgentEnvironmentModal__empty'>
                    <FormattedMessage
                        id='agent_harness.secrets.empty'
                        defaultMessage='No workspace secrets configured yet.'
                    />
                </div>
            );
        }
        return customSecretKeys.map((key) => (
            <div
                key={key}
                className='AgentEnvironmentModal__secretRow'
                data-testid={`agent-secret-row-${key}`}
            >
                <code className='AgentEnvironmentModal__secretKey'>{key}</code>
                <RemoveAccessButton
                    target={key}
                    secret={true}
                    className='btn btn-danger btn-xs'
                    disabled={busyAction !== null}
                    onConfirm={() => handleDeleteSecret(key)}
                    data-testid={`agent-secret-delete-${key}`}
                >
                    <TrashCanOutlineIcon size={13}/>
                    <FormattedMessage
                        id='agent_harness.secrets.delete'
                        defaultMessage='Remove'
                    />
                </RemoveAccessButton>
            </div>
        ));
    };

    const renderWorkspaceContent = () => {
        if (workspaceLoading && !environment) {
            return (
                <div className='AgentEnvironmentModal__loading'>
                    <FormattedMessage
                        id='agent_harness.workspace.loading'
                        defaultMessage='Loading workspace details…'
                    />
                </div>
            );
        }
        if (workspaceError && !environment) {
            return (
                <div className='AgentEnvironmentModal__empty'>
                    <p>{workspaceError}</p>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-sm'
                        onClick={loadWorkspace}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.retry'
                            defaultMessage='Retry'
                        />
                    </button>
                </div>
            );
        }
        if (!environment) {
            return (
                <div className='AgentEnvironmentModal__empty'>
                    <p>
                        <FormattedMessage
                            id='agent_harness.modal.no_environment'
                            defaultMessage='No active agent workspace. Click below to provision one.'
                        />
                    </p>
                    <button
                        type='button'
                        className='btn btn-primary btn-sm'
                        disabled={busyAction !== null}
                        onClick={loadWorkspace}
                    >
                        <FormattedMessage
                            id='agent_harness.modal.provision'
                            defaultMessage='Provision workspace'
                        />
                    </button>
                </div>
            );
        }

        const workspaceName = environment.name === 'Personal Workspace' ? formatMessage({
            id: 'agent_harness.workspace.personal_name',
            defaultMessage: 'Personal Workspace',
            description: 'Default name assigned by the server to a personal agent workspace. Custom names are shown unchanged.',
        }) : environment.name;
        const workspaceType = {
            external: formatMessage({id: 'agent_harness.workspace.type_external', defaultMessage: 'External', description: 'Workspace hosted outside Bettermost'}),
            docker: 'Docker',
            k8s: 'Kubernetes',
        }[environment.provisioner_kind] || environment.provisioner_kind;

        return (
            <>
                <div className='AgentEnvironmentModal__statusCard'>
                    <div className='AgentEnvironmentModal__statusHeader'>
                        <div>
                            <div className='AgentEnvironmentModal__envName'>
                                <FormattedMessage
                                    id='agent_harness.workspace.connection'
                                    defaultMessage='Agent connection'
                                    description='Technical connection shared by the user’s AI accounts'
                                />
                            </div>
                            <div className='AgentEnvironmentModal__envSub'>
                                {managedWorkspace ? (
                                    <FormattedMessage
                                        id='agent_harness.workspace.managed'
                                        defaultMessage='This is where your agents run tasks. A paused workspace starts automatically with your next request.'
                                        description='The server manages the lifecycle of this workspace'
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.workspace.external'
                                        defaultMessage='Your organization manages this connection. If an agent cannot start, contact your administrator.'
                                        description='An external machine hosts the agents'
                                    />
                                )}
                            </div>
                        </div>
                        <span
                            className={`AgentEnvironmentModal__statusBadge AgentEnvironmentModal__statusBadge--${environment.status}`}
                            data-testid='agent-env-status-badge'
                        >
                            {getWorkspaceStatusLabel(environment.status, intl)}
                        </span>
                    </div>

                    {workspaceOffline && environment.last_heartbeat_at > 0 && (
                        <div className='AgentSettings__mutedText'>
                            <FormattedMessage
                                id='agent_harness.workspace.last_seen'
                                defaultMessage='Last seen {relativeTime}'
                                values={{relativeTime: formatRelativeTime(environment.last_heartbeat_at, intl)}}
                            />
                        </div>
                    )}

                    {managedWorkspace && (
                        <div className='AgentEnvironmentModal__actions'>
                            <button
                                type='button'
                                className='btn btn-primary btn-sm'
                                disabled={busyAction !== null || environment.status === 'ready'}
                                onClick={handleWake}
                                data-testid='agent-env-wake-btn'
                            >
                                <PlayOutlineIcon size={15}/>
                                <FormattedMessage
                                    id='agent_harness.workspace.wake'
                                    defaultMessage='Wake workspace'
                                />
                            </button>
                            <button
                                type='button'
                                className='btn btn-tertiary btn-sm'
                                disabled={busyAction !== null || environment.status === 'suspended'}
                                onClick={handleSuspend}
                                data-testid='agent-env-suspend-btn'
                            >
                                <PauseIcon size={15}/>
                                <FormattedMessage
                                    id='agent_harness.workspace.suspend'
                                    defaultMessage='Suspend workspace'
                                />
                            </button>
                        </div>
                    )}
                </div>

                {managedWorkspace && secretsSupported && secretTemplates.length > 0 && (
                    <section
                        className='AgentEnvironmentModal__section'
                        aria-labelledby='agent-integrations-heading'
                    >
                        <h3
                            id='agent-integrations-heading'
                            className='AgentEnvironmentModal__sectionTitle'
                        >
                            <FormattedMessage
                                id='agent_harness.secret_templates.heading'
                                defaultMessage='Integrations'
                            />
                        </h3>
                        <SecretTemplatesSection
                            templates={secretTemplates}
                            secretKeys={secretKeys}
                            disabled={busyAction !== null}
                            onSave={handleSaveTemplateSecrets}
                            onRemove={handleDeleteSecret}
                        />
                    </section>
                )}

                <div className='AgentSettings__disclosure'>
                    <button
                        type='button'
                        className='AgentSettings__disclosureTrigger'
                        aria-expanded={advancedSecretsOpen}
                        onClick={() => setAdvancedSecretsOpen((v) => !v)}
                        data-testid='agent-workspace-secrets-toggle'
                    >
                        {advancedSecretsOpen ? <ChevronDownIcon size={16}/> : <ChevronRightIcon size={16}/>}
                        <KeyVariantIcon size={15}/>
                        <span>
                            <FormattedMessage
                                id='agent_harness.workspace.secrets_heading'
                                defaultMessage='Workspace secrets'
                            />
                        </span>
                    </button>

                    {advancedSecretsOpen && (
                        <div className='AgentSettings__disclosureBody'>
                            {secretsSupported ? (
                                <>
                                    <p className='AgentEnvironmentModal__hint'>
                                        <FormattedMessage
                                            id='agent_harness.secrets.hint'
                                            defaultMessage='Secrets are write-only and injected into your isolated workspace. Saving or removing a secret may restart your workspace container.'
                                        />
                                    </p>
                                    <form
                                        className='AgentEnvironmentModal__secretForm'
                                        onSubmit={handleSaveSecret}
                                    >
                                        <input
                                            type='text'
                                            className='form-control'
                                            value={newSecretKey}
                                            onChange={(e) => setNewSecretKey(e.target.value)}
                                            placeholder='OPENAI_API_KEY'
                                            aria-label={formatMessage({id: 'agent_harness.secrets.key_label', defaultMessage: 'Secret key name'})}
                                            data-testid='agent-secret-key-input'
                                        />
                                        <input
                                            type='password'
                                            className='form-control'
                                            value={newSecretValue}
                                            onChange={(e) => setNewSecretValue(e.target.value)}
                                            placeholder={formatMessage({id: 'agent_harness.secrets.value_placeholder', defaultMessage: 'Secret value'})}
                                            aria-label={formatMessage({id: 'agent_harness.secrets.value_label', defaultMessage: 'Secret value'})}
                                            autoComplete='new-password'
                                            data-testid='agent-secret-value-input'
                                        />
                                        <button
                                            type='submit'
                                            className='btn btn-primary btn-sm'
                                            disabled={busyAction !== null}
                                            data-testid='agent-secret-save-btn'
                                        >
                                            <FormattedMessage
                                                id='agent_harness.secrets.save'
                                                defaultMessage='Save'
                                            />
                                        </button>
                                    </form>
                                    {secretFormError && (
                                        <div
                                            className='AgentSettings__fieldError'
                                            role='alert'
                                        >
                                            {secretFormError}
                                        </div>
                                    )}

                                    <div className='AgentEnvironmentModal__secretList'>
                                        {renderSecretsList()}
                                    </div>
                                </>
                            ) : (
                                <div
                                    className='AgentEnvironmentModal__alert AgentEnvironmentModal__alert--info'
                                    data-testid='agent-secrets-unsupported'
                                >
                                    <FormattedMessage
                                        id='agent_harness.secrets.external_info'
                                        defaultMessage='Credentials for this external runner are managed directly on the host machine running the workspace.'
                                    />
                                </div>
                            )}
                        </div>
                    )}
                </div>

                <div className='AgentSettings__disclosure'>
                    <button
                        type='button'
                        className='AgentSettings__disclosureTrigger'
                        aria-expanded={technicalOpen}
                        onClick={() => setTechnicalOpen((v) => !v)}
                        data-testid='agent-workspace-technical-toggle'
                    >
                        {technicalOpen ? <ChevronDownIcon size={16}/> : <ChevronRightIcon size={16}/>}
                        <span>
                            <FormattedMessage
                                id='agent_harness.workspace.technical_details'
                                defaultMessage='Technical details'
                            />
                        </span>
                    </button>

                    {technicalOpen && (
                        <div className='AgentSettings__disclosureBody'>
                            <dl className='AgentEnvironmentModal__metaGrid'>
                                <div>
                                    <dt>
                                        <FormattedMessage
                                            id='agent_harness.workspace.environment'
                                            defaultMessage='Environment'
                                            description='Name and type of the workspace running agents'
                                        />
                                    </dt>
                                    <dd>{[workspaceName, workspaceType].filter(Boolean).join(' · ')}</dd>
                                </div>
                                {environment.workspace_root && (
                                    <div>
                                        <dt>
                                            <FormattedMessage
                                                id='agent_harness.workspace.path'
                                                defaultMessage='Workspace folder'
                                                description='Path on the machine where the selected agent runs'
                                            />
                                        </dt>
                                        <dd><code>{environment.workspace_root}</code></dd>
                                    </div>
                                )}
                                <div>
                                    <dt>
                                        <FormattedMessage
                                            id='agent_harness.workspace.env_id'
                                            defaultMessage='Workspace ID'
                                        />
                                    </dt>
                                    <dd className='AgentSettings__copyDd'>
                                        <code>{environment.id}</code>
                                        <button
                                            type='button'
                                            className='AgentSettings__miniCopyBtn'
                                            onClick={() => handleCopyText('env-id', environment.id)}
                                            aria-label={formatMessage({
                                                id: 'agent_harness.workspace.copy_id',
                                                defaultMessage: 'Copy workspace ID',
                                            })}
                                        >
                                            <ContentCopyIcon size={12}/>
                                        </button>
                                    </dd>
                                </div>
                                <div>
                                    <dt>
                                        <FormattedMessage
                                            id='agent_harness.modal.last_heartbeat'
                                            defaultMessage='Last heartbeat'
                                        />
                                    </dt>
                                    <dd>{environment.last_heartbeat_at ? intl.formatDate(environment.last_heartbeat_at, {dateStyle: 'medium', timeStyle: 'short'}) : '—'}</dd>
                                </div>
                                <div>
                                    <dt>
                                        <FormattedMessage
                                            id='agent_harness.modal.idle_suspend'
                                            defaultMessage='Idle suspend'
                                        />
                                    </dt>
                                    <dd>
                                        {environment.idle_suspend_minutes ? formatMessage({
                                            id: 'agent_harness.workspace.duration_minutes',
                                            defaultMessage: '{minutes} min',
                                            description: 'Inactivity duration before the workspace is paused',
                                        }, {minutes: environment.idle_suspend_minutes}) : '—'}
                                    </dd>
                                </div>
                            </dl>

                            <div className='AgentSettings__dangerZone'>
                                <div className='AgentSettings__dangerHeader'>
                                    <FormattedMessage
                                        id='agent_harness.workspace.danger_zone'
                                        defaultMessage='Reset or remove workspace'
                                    />
                                </div>
                                <div className='AgentEnvironmentModal__actions'>
                                    {managedWorkspace && (
                                        <button
                                            type='button'
                                            className='btn btn-tertiary btn-xs'
                                            disabled={busyAction !== null}
                                            onClick={() => setConfirmAction('recreate')}
                                            data-testid='agent-env-recreate-btn'
                                        >
                                            <RefreshIcon size={14}/>
                                            <FormattedMessage
                                                id='agent_harness.modal.recreate'
                                                defaultMessage='Recreate workspace'
                                            />
                                        </button>
                                    )}
                                    <button
                                        type='button'
                                        className='btn btn-danger btn-xs'
                                        disabled={busyAction !== null}
                                        onClick={() => setConfirmAction('delete')}
                                        data-testid='agent-env-delete-btn'
                                    >
                                        <TrashCanOutlineIcon size={14}/>
                                        <FormattedMessage
                                            id='agent_harness.modal.delete'
                                            defaultMessage='Delete workspace'
                                        />
                                    </button>
                                </div>

                                {confirmAction && (
                                    <div
                                        className='AgentEnvironmentModal__confirmBox'
                                        data-testid='agent-env-confirm-box'
                                    >
                                        <p>
                                            {confirmAction === 'recreate' ? recreateStorageConsequence : destroyStorageConsequence}
                                        </p>
                                        <div className='AgentEnvironmentModal__confirmButtons'>
                                            <button
                                                type='button'
                                                className='btn btn-danger btn-xs'
                                                disabled={busyAction !== null}
                                                onClick={confirmAction === 'recreate' ? handleRecreate : handleDelete}
                                                data-testid='agent-env-confirm-yes'
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.modal.confirm_yes'
                                                    defaultMessage='Confirm'
                                                />
                                            </button>
                                            <button
                                                type='button'
                                                className='btn btn-tertiary btn-xs'
                                                onClick={() => setConfirmAction(null)}
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.modal.confirm_cancel'
                                                    defaultMessage='Cancel'
                                                />
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}
                </div>
            </>
        );
    };

    return (
        <div
            className={classNames('AgentEnvironmentModal__body', {
                'AgentEnvironmentModal__body--embedded': embedded,
            })}
            data-testid='agent-environment-modal'
        >
            <div
                className='sr-only'
                role='status'
                aria-live='polite'
            >
                {liveAnnouncement}
            </div>

            <div
                className='AgentEnvironmentModal__tabs'
                role='tablist'
                onKeyDown={handleTabKeyDown}
            >
                <button
                    ref={(el) => {
                        tabRefs.current.providers = el;
                    }}
                    id='agent-settings-tab-providers'
                    type='button'
                    role='tab'
                    aria-selected={activeTab === 'providers'}
                    aria-controls='agent-settings-panel-providers'
                    tabIndex={activeTab === 'providers' ? 0 : -1}
                    className={classNames('AgentEnvironmentModal__tab', {
                        'AgentEnvironmentModal__tab--active': activeTab === 'providers',
                    })}
                    onClick={() => setActiveTab('providers')}
                    data-testid='agent-env-tab-providers'
                >
                    <FormattedMessage
                        id='agent_harness.settings.tab.providers'
                        defaultMessage='AI accounts'
                        description='Sign in to the AI services used for personal tasks'
                    />
                </button>
                <button
                    ref={(el) => {
                        tabRefs.current.workspace = el;
                    }}
                    id='agent-settings-tab-workspace'
                    type='button'
                    role='tab'
                    aria-selected={activeTab === 'workspace'}
                    aria-controls='agent-settings-panel-workspace'
                    tabIndex={activeTab === 'workspace' ? 0 : -1}
                    className={classNames('AgentEnvironmentModal__tab', {
                        'AgentEnvironmentModal__tab--active': activeTab === 'workspace',
                    })}
                    onClick={() => setActiveTab('workspace')}
                    data-testid='agent-env-tab-workspace'
                >
                    <FormattedMessage
                        id='agent_harness.settings.tab.workspace'
                        defaultMessage='Workspace'
                    />
                </button>
            </div>

            {actionError && (
                <div
                    className='AgentEnvironmentModal__alert AgentEnvironmentModal__alert--error'
                    role='alert'
                >
                    {actionError}
                </div>
            )}

            <div className='AgentEnvironmentModal__content'>
                {activeTab === 'providers' && (
                    <div
                        id='agent-settings-panel-providers'
                        role='tabpanel'
                        aria-labelledby='agent-settings-tab-providers'
                        className='AgentEnvironmentModal__section'
                    >
                        <div className='AgentEnvironmentModal__sectionHeader'>
                            <p className='AgentSettings__intro'>
                                {providers.some((provider) => getProviderEligibility(provider).eligible) ? (
                                    <FormattedMessage
                                        id='agent_harness.providers.intro'
                                        defaultMessage='Choose a connected agent and its access level in each chat.'
                                        description='Where to change settings for just one task'
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.providers.start'
                                        defaultMessage='Connect one AI account to start. You can add others later.'
                                        description='One connection is sufficient for a first agent task'
                                    />
                                )}
                            </p>
                            <button
                                type='button'
                                className='btn btn-tertiary btn-xs'
                                disabled={probing || workspaceOffline}
                                onClick={handleProbeProviders}
                                data-testid='agent-providers-probe-btn'
                            >
                                <RefreshIcon size={14}/>
                                {probing ? (
                                    <FormattedMessage
                                        id='agent_harness.providers.checking'
                                        defaultMessage='Checking…'
                                    />
                                ) : (
                                    <FormattedMessage
                                        id='agent_harness.providers.check_btn'
                                        defaultMessage='Check providers'
                                    />
                                )}
                            </button>
                        </div>

                        {workspaceOffline && (
                            <div
                                className='AgentSettings__inlineBanner AgentSettings__inlineBanner--warning'
                                role='status'
                                data-testid='agent-providers-offline-banner'
                            >
                                <span>
                                    <FormattedMessage
                                        id='agent_harness.providers.workspace_offline'
                                        defaultMessage='Your workspace is disconnected. Showing last known providers.'
                                    />
                                </span>
                                {managedWorkspace && environment?.status === 'suspended' ? (
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs'
                                        disabled={busyAction !== null}
                                        onClick={handleWake}
                                    >
                                        <FormattedMessage
                                            id='agent_harness.workspace.wake'
                                            defaultMessage='Wake workspace'
                                        />
                                    </button>
                                ) : (
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs'
                                        onClick={() => setActiveTab('workspace')}
                                    >
                                        <FormattedMessage
                                            id='agent_harness.workspace.open'
                                            defaultMessage='Open workspace'
                                        />
                                    </button>
                                )}
                            </div>
                        )}

                        {probeError && (
                            <div
                                className='AgentSettings__inlineBanner AgentSettings__inlineBanner--error'
                                role='alert'
                            >
                                <span>{probeError}</span>
                                <button
                                    type='button'
                                    className='btn btn-tertiary btn-xs'
                                    onClick={handleProbeProviders}
                                >
                                    <FormattedMessage
                                        id='agent_harness.provider_action.try_again'
                                        defaultMessage='Try again'
                                    />
                                </button>
                            </div>
                        )}

                        {focusedProviderMissing && (
                            <div
                                ref={missingNoticeRef}
                                tabIndex={-1}
                                className='AgentSettings__inlineBanner AgentSettings__inlineBanner--info'
                                role='status'
                                data-testid='agent-provider-missing-notice'
                            >
                                <FormattedMessage
                                    id='agent_harness.providers.missing_notice'
                                    defaultMessage='This provider is no longer in your workspace.'
                                />
                            </div>
                        )}

                        {renderProvidersContent()}

                        <section
                            className='AgentSettings__serviceInfo'
                            data-testid='agent-services-help'
                        >
                            <strong>
                                <FormattedMessage
                                    id='agent_harness.providers.services'
                                    defaultMessage='Business services'
                                    description='Connections to corporate services are distinct from model accounts'
                                />
                            </strong>
                            <p>
                                <FormattedMessage
                                    id='agent_harness.providers.services_hint'
                                    defaultMessage='Your organization controls access to services such as mail, accounting or CRM. Ask your administrator which ones are available to this agent.'
                                    description='This screen does not receive a list of the tools available in a workspace'
                                />
                            </p>
                        </section>
                    </div>
                )}

                {activeTab === 'workspace' && (
                    <div
                        id='agent-settings-panel-workspace'
                        role='tabpanel'
                        aria-labelledby='agent-settings-tab-workspace'
                        className='AgentEnvironmentModal__section'
                    >
                        {renderWorkspaceContent()}
                    </div>
                )}
            </div>
        </div>
    );
};

const AgentEnvironmentModal: React.FC<Props> = ({
    onExited,
    initialTab = 'providers',
    focusProviderId,
    intent = 'details',
}) => (
    <GenericModal
        id='agentEnvironmentModal'
        className='AgentEnvironmentModal AgentSettingsModal'
        modalHeaderText={
            <span className='AgentEnvironmentModal__headerTitle'>
                <SettingsOutlineIcon size={20}/>
                <FormattedMessage
                    id='agent_harness.settings.title'
                    defaultMessage='Agent Settings'
                />
            </span>
        }
        onExited={onExited}
        compassDesign={true}
        bodyPadding={false}
    >
        <AgentSettingsContent
            initialTab={initialTab}
            focusProviderId={focusProviderId}
            intent={intent}
        />
    </GenericModal>
);

export default AgentEnvironmentModal;
