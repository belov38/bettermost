// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {useParams} from 'react-router-dom';

import {FolderOutlineIcon} from '@mattermost/compass-icons/components';
import type {
    AgentDriverKind,
    AgentReasoningEffort,
    AgentRuntimeMode,
    AgentSettingsModalIntent,
    AgentSettingsModalTab,
} from '@mattermost/types/agent_harness';

import {createDirectChannel} from 'mattermost-redux/actions/channels';
import {getUserByUsername} from 'mattermost-redux/actions/users';
import {Client4} from 'mattermost-redux/client';
import {getBool} from 'mattermost-redux/selectors/entities/preferences';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    createHarnessThread,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    getAgentThreadRoute,
    wakeHarnessEnvironment,
} from 'actions/agent_harness';
import {openModal} from 'actions/views/modals';
import {
    areAgentProvidersLoaded,
    areAgentProvidersLoading,
    getAgentEnvironment,
    getAgentHarnessDefaultRuntimeMode,
    getAgentProviders,
    getAgentProvidersError,
    getEligibleAgentProviders,
    getSystemAgentBotUserId,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import AgentComposer, {
    getSupportedReasoningEfforts,
    resolveConcreteModel,
    type AgentComposerAttachment,
} from 'components/agent_harness/composer/agent_composer';
import AgentEnvironmentModal from 'components/agent_harness/environment_modal/agent_environment_modal';
import {
    getProviderEligibility,
    hasSingleConfigurableProvider,
    isEnvironmentOffline,
    isManagedProvisioner,
} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';

import {getHistory} from 'utils/browser_history';
import {ModalIdentifiers, Preferences} from 'utils/constants';

import type {GlobalState} from 'types/store';

import './agent_center_view.scss';

const SYSTEM_AGENT_BOT_USERNAME = 'bettermost-agent';

// Preserve unsent new-thread draft across route transitions within the session.
let cachedNewThreadDraft = '';

const QUICK_PROMPTS = [
    {
        id: 'agent_harness.new_view.quick_summary',
        defaultMessage: 'Summarize this workspace',
        prompt: 'Give me a concise executive summary of what is in this workspace and highlight anything that needs attention.',
    },
    {
        id: 'agent_harness.new_view.quick_status',
        defaultMessage: 'Draft a status update',
        prompt: 'Review the latest changes and draft a clear, concise status update I can share with the team.',
    },
    {
        id: 'agent_harness.new_view.quick_review',
        defaultMessage: 'Review recent changes',
        prompt: 'Review the latest changes in this workspace and flag any risks, edge cases, or open questions.',
    },
];

const NewAgentThreadView: React.FC = () => {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const {team = ''} = useParams<{team?: string}>();

    const harnessEnabled = useSelector(isAgentHarnessEnabled);
    const currentUserId = useSelector(getCurrentUserId);
    const botUserId = useSelector(getSystemAgentBotUserId);
    const sendOnCtrlEnter = useSelector((state: GlobalState) => getBool(state, Preferences.CATEGORY_ADVANCED_SETTINGS, 'send_on_ctrl_enter'));
    const providers = useSelector(getAgentProviders);
    const eligibleProviders = useSelector(getEligibleAgentProviders);
    const providersLoaded = useSelector(areAgentProvidersLoaded);
    const providersLoading = useSelector(areAgentProvidersLoading);
    const providersError = useSelector(getAgentProvidersError);
    const environment = useSelector(getAgentEnvironment);
    const serverDefaultRuntimeMode = useSelector(getAgentHarnessDefaultRuntimeMode);

    const [draft, setDraft] = useState(() => cachedNewThreadDraft);
    const [attachments, setAttachments] = useState<AgentComposerAttachment[]>([]);
    const [selectedDriver, setSelectedDriver] = useState<AgentDriverKind>('claude');
    const [selectedProviderId, setSelectedProviderId] = useState<string>('');
    const [selectedModel, setSelectedModel] = useState<string>('');
    const [selectedReasoningEffort, setSelectedReasoningEffort] = useState<AgentReasoningEffort>('');
    const [selectedRuntimeMode, setSelectedRuntimeMode] = useState<AgentRuntimeMode | null>(null);
    const [cwdMode, setCwdMode] = useState<'default' | 'custom'>('default');
    const [customCwd, setCustomCwd] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [waking, setWaking] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [dmChannelId, setDmChannelId] = useState<string>('');

    useEffect(() => {
        if (!harnessEnabled) {
            return;
        }
        dispatch(fetchHarnessProviders());
        dispatch(fetchHarnessEnvironment());
    }, [dispatch, harnessEnabled]);

    // Auto-select the first eligible provider in stable order when none is selected yet.
    useEffect(() => {
        if (selectedProviderId || eligibleProviders.length === 0) {
            return;
        }
        const firstEligible = eligibleProviders[0];
        setSelectedProviderId(firstEligible.id);
        setSelectedDriver(firstEligible.driver_kind);
    }, [eligibleProviders, selectedProviderId]);

    const activeEligibleProvider = useMemo(() => {
        if (selectedProviderId) {
            return eligibleProviders.find((p) => p.id === selectedProviderId);
        }
        return eligibleProviders[0];
    }, [eligibleProviders, selectedProviderId]);

    const selectedProviderRecord = useMemo(() => {
        if (!selectedProviderId) {
            return activeEligibleProvider;
        }

        // Keep undefined when the previously selected instance vanished so the composer
        // does not mark a replacement provider checked before the user explicitly picks it.
        return providers.find((p) => p.id === selectedProviderId);
    }, [providers, selectedProviderId, activeEligibleProvider]);

    const selectedProviderBecameIneligible = Boolean(
        selectedProviderId &&
        providersLoaded &&
        !activeEligibleProvider,
    );

    const activeProvider = activeEligibleProvider ?? selectedProviderRecord;

    const resolvedRuntimeMode = useMemo<AgentRuntimeMode>(() => {
        const supported = activeProvider?.capabilities?.runtime_modes;
        const hasSupportedList = Boolean(supported && supported.length > 0);
        if (selectedRuntimeMode && (!hasSupportedList || supported!.includes(selectedRuntimeMode))) {
            return selectedRuntimeMode;
        }
        if (!hasSupportedList || supported!.includes(serverDefaultRuntimeMode)) {
            return serverDefaultRuntimeMode;
        }
        if (supported!.includes('full-access')) {
            return 'full-access';
        }
        return supported![0];
    }, [activeProvider, selectedRuntimeMode, serverDefaultRuntimeMode]);

    const handleDraftChange = useCallback((next: string) => {
        setDraft(next);
        cachedNewThreadDraft = next;
    }, []);

    const handleModelChange = useCallback((nextModel: string) => {
        setSelectedModel(nextModel);
        if (selectedReasoningEffort) {
            const supported = getSupportedReasoningEfforts(activeProvider?.driver_kind || selectedDriver, activeProvider, nextModel);
            if (!supported.includes(selectedReasoningEffort)) {
                setSelectedReasoningEffort('');
            }
        }
    }, [activeProvider, selectedDriver, selectedReasoningEffort]);

    const handleProviderChange = useCallback((next: {driverKind: AgentDriverKind; providerInstanceId: string}) => {
        const matched = eligibleProviders.find((p) => p.id === next.providerInstanceId);
        if (!matched) {
            return;
        }
        if (matched.id === selectedProviderId && matched.driver_kind === selectedDriver) {
            return;
        }
        setSelectedDriver(matched.driver_kind);
        setSelectedProviderId(matched.id);
        const resolvedDefaultModel = resolveConcreteModel(matched, '');
        setSelectedModel(resolvedDefaultModel.id);
        setSelectedReasoningEffort('');
        const modes = matched.capabilities?.runtime_modes;
        if (selectedRuntimeMode && modes && modes.length > 0 && !modes.includes(selectedRuntimeMode)) {
            setSelectedRuntimeMode(null);
        }
    }, [eligibleProviders, selectedDriver, selectedProviderId, selectedRuntimeMode]);

    // Quietly resolve/create the bot DM channel (without navigating) when uploading first-message files.
    const resolveBotDmChannelId = useCallback(async (): Promise<string> => {
        if (dmChannelId) {
            return dmChannelId;
        }
        let targetBotId = botUserId;
        if (!targetBotId) {
            const userRes = await dispatch(getUserByUsername(SYSTEM_AGENT_BOT_USERNAME));
            targetBotId = userRes.data?.id || '';
        }
        if (!targetBotId || !currentUserId) {
            return '';
        }
        const chRes = await dispatch(createDirectChannel(currentUserId, targetBotId));
        const resolvedId = chRes.data?.id || '';
        if (resolvedId) {
            setDmChannelId(resolvedId);
        }
        return resolvedId;
    }, [dmChannelId, botUserId, currentUserId, dispatch]);

    const handleAddFiles = useCallback(async (files: File[]) => {
        const channelId = await resolveBotDmChannelId();
        if (!channelId) {
            setErrorText(formatMessage({
                id: 'agent_harness.new_view.upload_channel_error',
                defaultMessage: 'Could not initialize file upload channel.',
            }));
            return;
        }
        await Promise.all(files.map(async (file) => {
            const localId = `new_upload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            setAttachments((prev) => [
                ...prev,
                {id: localId, name: file.name, size: file.size, uploading: true},
            ]);
            try {
                const formData = new FormData();
                formData.append('channel_id', channelId);
                formData.append('files', file);
                const resp = await Client4.uploadFile(formData);
                const info = resp?.file_infos?.[0];
                if (!info?.id) {
                    throw new Error('Upload failed');
                }
                setAttachments((prev) => prev.map((item) => (
                    item.id === localId ? {...item, fileId: info.id, uploading: false} : item
                )));
            } catch (err) {
                const msg = (err as {message?: string})?.message || formatMessage({
                    id: 'agent_harness.composer.upload_failed',
                    defaultMessage: 'Upload failed',
                });
                setAttachments((prev) => prev.map((item) => (
                    item.id === localId ? {...item, uploading: false, error: msg} : item
                )));
            }
        }));
    }, [resolveBotDmChannelId, formatMessage]);

    const handleRemoveAttachment = useCallback((id: string) => {
        setAttachments((prev) => prev.filter((item) => item.id !== id));
    }, []);

    const handleOpenSettingsModal = useCallback((options?: {
        tab?: AgentSettingsModalTab;
        providerInstanceId?: string;
        intent?: AgentSettingsModalIntent;
    }) => {
        dispatch(openModal({
            modalId: ModalIdentifiers.AGENT_ENVIRONMENT,
            dialogType: AgentEnvironmentModal,
            dialogProps: {
                initialTab: options?.tab ?? 'providers',
                focusProviderId: options?.providerInstanceId,
                intent: options?.intent,
            },
        }));
    }, [dispatch]);

    const handleWakeWorkspace = useCallback(async () => {
        if (waking) {
            return;
        }
        setWaking(true);
        await dispatch(wakeHarnessEnvironment());
        setWaking(false);
    }, [waking, dispatch]);

    const workspaceOffline = isEnvironmentOffline(environment);
    const managedSuspendedAutoWake = Boolean(
        isManagedProvisioner(environment?.provisioner_kind) &&
        environment?.status === 'suspended' &&
        activeEligibleProvider,
    );
    const workspaceBlocked = workspaceOffline && !managedSuspendedAutoWake;
    const sendBlocked = workspaceBlocked || !activeEligibleProvider;

    const handleSubmit = useCallback(async () => {
        if (submitting || sendBlocked || !activeEligibleProvider) {
            return;
        }
        const prompt = draft.trim();
        if (!prompt) {
            return;
        }
        const readyFileIds = attachments.filter((a) => Boolean(a.fileId) && !a.error).map((a) => a.fileId as string);
        const trimmedCustomCwd = cwdMode === 'custom' ? customCwd.trim() : '';

        setSubmitting(true);
        setErrorText(null);

        const effectiveDriver = activeEligibleProvider.driver_kind;
        const resolvedModel = resolveConcreteModel(activeEligibleProvider, selectedModel);
        const supportedEfforts = getSupportedReasoningEfforts(effectiveDriver, activeEligibleProvider, resolvedModel.id);
        const effectiveEffort = selectedReasoningEffort && supportedEfforts.includes(selectedReasoningEffort) ?
            selectedReasoningEffort :
            undefined;

        // Always send the exact resolved concrete model and runtime_mode displayed in the composer
        // so server defaults cannot silently diverge from the user's visible selection.
        const res = await dispatch(createHarnessThread({
            driver_kind: effectiveDriver,
            provider_instance_id: activeEligibleProvider.id,
            model: resolvedModel.id || undefined,
            reasoning_effort: effectiveEffort,
            runtime_mode: resolvedRuntimeMode,
            cwd: trimmedCustomCwd || undefined,
            initial_prompt: prompt,
            file_ids: readyFileIds.length > 0 ? readyFileIds : undefined,
        }));

        setSubmitting(false);

        if (res.error || !res.data) {
            setErrorText(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.new_thread.error',
                    defaultMessage: 'Failed to create agent thread.',
                }),
            );
            dispatch(fetchHarnessProviders());
            return;
        }

        handleDraftChange('');
        setAttachments([]);

        // Replace /agents/new so browser Back returns to the prior destination instead of an empty form.
        getHistory().replace(getAgentThreadRoute(team, res.data.id));
    }, [
        submitting,
        sendBlocked,
        activeEligibleProvider,
        draft,
        attachments,
        cwdMode,
        customCwd,
        dispatch,
        selectedModel,
        selectedReasoningEffort,
        resolvedRuntimeMode,
        formatMessage,
        handleDraftChange,
        team,
    ]);

    if (!harnessEnabled) {
        return (
            <div className='AgentCenterView'>
                <div className='AgentCenterView__emptyState'>
                    <h2>
                        <FormattedMessage
                            id='agent_harness.center_view.disabled_title'
                            defaultMessage='Agent Harness is not enabled'
                        />
                    </h2>
                </div>
            </div>
        );
    }

    const envRoot = environment?.workspace_root || '';
    const runnerReady = environment?.status === 'ready';
    const currentDriverKind = activeProvider?.driver_kind || selectedDriver;
    const singleConfigurableProvider = hasSingleConfigurableProvider(providers);
    const managedSuspended = isManagedProvisioner(environment?.provisioner_kind) && environment?.status === 'suspended';

    const banner = (() => {
        if (workspaceOffline) {
            return (
                <div
                    className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                    data-testid='new-agent-workspace-offline-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.workspace_disconnected'
                            defaultMessage='Your workspace is disconnected.'
                        />
                    </span>
                    {managedSuspended ? (
                        <button
                            type='button'
                            className='AgentCenterView__bannerBtn'
                            disabled={waking}
                            onClick={handleWakeWorkspace}
                        >
                            <FormattedMessage
                                id='agent_harness.workspace.wake'
                                defaultMessage='Wake workspace'
                            />
                        </button>
                    ) : (
                        <button
                            type='button'
                            className='AgentCenterView__bannerBtn'
                            onClick={() => handleOpenSettingsModal({tab: 'workspace'})}
                        >
                            <FormattedMessage
                                id='agent_harness.workspace.open'
                                defaultMessage='Open workspace'
                            />
                        </button>
                    )}
                </div>
            );
        }
        if (!providersLoaded && providersLoading) {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='new-agent-providers-loading-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.providers.checking_announcement'
                            defaultMessage='Checking providers…'
                        />
                    </span>
                </div>
            );
        }
        if (!providersLoaded && providersError) {
            return (
                <div
                    className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                    data-testid='new-agent-providers-error-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.providers.load_failed'
                            defaultMessage='Couldn’t load workspace providers.'
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => dispatch(fetchHarnessProviders())}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.retry'
                            defaultMessage='Retry'
                        />
                    </button>
                </div>
            );
        }
        if (providersLoaded && eligibleProviders.length === 0) {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='new-agent-no-providers-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.new_view.connect_provider_prompt'
                            defaultMessage='Connect a provider to start a thread.'
                        />
                    </span>
                    {singleConfigurableProvider ? (
                        <button
                            type='button'
                            className='AgentCenterView__bannerBtn'
                            onClick={() => handleOpenSettingsModal({
                                tab: 'providers',
                                providerInstanceId: singleConfigurableProvider.id,
                                intent: 'connect',
                            })}
                        >
                            <FormattedMessage
                                id='agent_harness.new_view.connect_named_provider'
                                defaultMessage='Connect {provider}'
                                values={{provider: singleConfigurableProvider.display_name || getAgentDriverDisplayName(singleConfigurableProvider.driver_kind)}}
                            />
                        </button>
                    ) : (
                        <button
                            type='button'
                            className='AgentCenterView__bannerBtn'
                            onClick={() => handleOpenSettingsModal({tab: 'providers'})}
                        >
                            <FormattedMessage
                                id='agent_harness.new_view.configure_providers'
                                defaultMessage='Configure providers…'
                            />
                        </button>
                    )}
                </div>
            );
        }
        if (selectedProviderBecameIneligible) {
            const lostName = selectedProviderRecord?.display_name || getAgentDriverDisplayName(currentDriverKind);
            const reason = getProviderEligibility(selectedProviderRecord).reason;
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    data-testid='new-agent-provider-lost-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.new_view.selected_provider_unavailable'
                            defaultMessage='{provider} is no longer ready. Choose another provider or update settings.'
                            values={{provider: lostName}}
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={() => handleOpenSettingsModal({
                            tab: 'providers',
                            providerInstanceId: selectedProviderId,
                            intent: reason === 'unauthenticated' || reason === 'no_models' ? 'connect' : 'details',
                        })}
                    >
                        <FormattedMessage
                            id='agent_harness.new_view.configure_providers'
                            defaultMessage='Configure providers…'
                        />
                    </button>
                </div>
            );
        }
        return null;
    })();

    return (
        <div
            className='AgentCenterView'
            data-testid='new-agent-thread-view'
        >
            <header className='AgentCenterView__header'>
                <div className='AgentCenterView__headerLeft'>
                    <span className='AgentCenterView__botBadge'>
                        <AgentProviderIcon
                            driverKind={currentDriverKind}
                            size={17}
                        />
                    </span>
                    <span className='AgentCenterView__titleText'>
                        <FormattedMessage
                            id='agent_harness.new_thread.title'
                            defaultMessage='New Agent Thread'
                        />
                    </span>
                </div>
                <div className='AgentCenterView__headerRight'>
                    {environment && (
                        <button
                            type='button'
                            className={`AgentCenterView__statusPill AgentCenterView__statusPill--${runnerReady ? 'ready' : 'disconnected'}`}
                            onClick={() => handleOpenSettingsModal({tab: 'workspace'})}
                            style={{border: 'none', cursor: 'pointer'}}
                            data-testid='new-agent-thread-env-pill'
                        >
                            {runnerReady ? (
                                <FormattedMessage
                                    id='agent_harness.new_view.runner_ready'
                                    defaultMessage='Runner ready'
                                />
                            ) : (
                                <FormattedMessage
                                    id='agent_harness.new_view.runner_offline'
                                    defaultMessage='Runner offline'
                                />
                            )}
                        </button>
                    )}
                </div>
            </header>

            <div className='NewAgentThreadView__stage'>
                <div className='NewAgentThreadView__box'>
                    <div className='NewAgentThreadView__hero'>
                        <div className='NewAgentThreadView__heroIcon'>
                            <AgentProviderIcon
                                driverKind={currentDriverKind}
                                size={26}
                            />
                        </div>
                        <h1>
                            <FormattedMessage
                                id='agent_harness.new_view.hero_title'
                                defaultMessage='What should the agent work on?'
                            />
                        </h1>
                        <p>
                            <FormattedMessage
                                id='agent_harness.new_view.hero_subtitle'
                                defaultMessage='Private thread · Only you and the agent'
                            />
                        </p>
                    </div>

                    <div className='NewAgentThreadView__cwdRow'>
                        <span className='NewAgentThreadView__cwdLabel'>
                            <FolderOutlineIcon size={14}/>
                            <FormattedMessage
                                id='agent_harness.new_view.working_directory'
                                defaultMessage='Working directory'
                            />
                        </span>
                        <div className='NewAgentThreadView__cwdControls'>
                            <select
                                className='NewAgentThreadView__cwdSelect'
                                value={cwdMode}
                                onChange={(e) => setCwdMode(e.target.value as 'default' | 'custom')}
                                disabled={submitting}
                                aria-label={formatMessage({
                                    id: 'agent_harness.new_view.working_directory',
                                    defaultMessage: 'Working directory',
                                })}
                                data-testid='new-agent-thread-cwd-mode'
                            >
                                <option value='default'>
                                    {envRoot ?
                                        formatMessage({
                                            id: 'agent_harness.new_view.workspace_default_with_path',
                                            defaultMessage: 'Workspace default ({path})',
                                        }, {path: envRoot}) :
                                        formatMessage({
                                            id: 'agent_harness.new_view.workspace_default',
                                            defaultMessage: 'Workspace default',
                                        })}
                                </option>
                                <option value='custom'>
                                    {formatMessage({
                                        id: 'agent_harness.new_view.custom_directory',
                                        defaultMessage: 'Custom directory...',
                                    })}
                                </option>
                            </select>

                            {cwdMode === 'custom' && (
                                <input
                                    type='text'
                                    className='NewAgentThreadView__cwdInput'
                                    value={customCwd}
                                    onChange={(e) => setCustomCwd(e.target.value)}
                                    placeholder={envRoot ? `${envRoot}/subdir` : '/path/on/runner'}
                                    disabled={submitting}
                                    aria-label={formatMessage({
                                        id: 'agent_harness.new_view.custom_directory_input',
                                        defaultMessage: 'Custom directory path on runner',
                                    })}
                                    data-testid='new-agent-thread-cwd-input'
                                />
                            )}
                        </div>
                    </div>

                    <AgentComposer
                        value={draft}
                        onChange={handleDraftChange}
                        autoFocus={true}
                        placeholder={formatMessage({
                            id: 'agent_harness.new_thread.prompt_placeholder',
                            defaultMessage: 'Describe what you want the agent to work on...',
                        })}
                        providers={eligibleProviders}
                        currentProvider={activeProvider ?? null}
                        driverKind={currentDriverKind}
                        providerInstanceId={activeProvider?.id || selectedProviderId}
                        model={selectedModel}
                        reasoningEffort={selectedReasoningEffort}
                        runtimeMode={resolvedRuntimeMode}
                        onProviderChange={handleProviderChange}
                        onManageProviders={() => handleOpenSettingsModal({tab: 'providers'})}
                        onModelChange={handleModelChange}
                        onReasoningEffortChange={setSelectedReasoningEffort}
                        onRuntimeModeChange={setSelectedRuntimeMode}
                        sendBlocked={sendBlocked}
                        isSubmitting={submitting}
                        onSubmit={handleSubmit}
                        attachments={attachments}
                        onAddFiles={handleAddFiles}
                        onRemoveAttachment={handleRemoveAttachment}
                        banner={banner}
                        errorText={errorText}
                        sendOnCtrlEnter={sendOnCtrlEnter}
                        allowEmptyWithAttachments={false}
                        testIdPrefix='new-agent-composer'
                    />

                    <div className='NewAgentThreadView__chips'>
                        {QUICK_PROMPTS.map((chip) => (
                            <button
                                key={chip.id}
                                type='button'
                                className='NewAgentThreadView__chip'
                                onClick={() => handleDraftChange(chip.prompt)}
                            >
                                <FormattedMessage
                                    id={chip.id}
                                    defaultMessage={chip.defaultMessage}
                                />
                            </button>
                        ))}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default NewAgentThreadView;
