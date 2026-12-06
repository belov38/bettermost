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
} from 'actions/agent_harness';
import {openModal} from 'actions/views/modals';
import {
    getAgentEnvironment,
    getAgentHarnessDefaultRuntimeMode,
    getAgentProviders,
    getSystemAgentBotUserId,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import AgentComposer, {
    getSupportedReasoningEfforts,
    resolveConcreteModel,
    type AgentComposerAttachment,
} from 'components/agent_harness/composer/agent_composer';
import AgentEnvironmentModal from 'components/agent_harness/environment_modal/agent_environment_modal';
import AgentProviderIcon from 'components/agent_harness/provider_icon';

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
    const [errorText, setErrorText] = useState<string | null>(null);
    const [dmChannelId, setDmChannelId] = useState<string>('');

    useEffect(() => {
        if (!harnessEnabled) {
            return;
        }
        dispatch(fetchHarnessProviders());
        dispatch(fetchHarnessEnvironment());
    }, [dispatch, harnessEnabled]);

    // Auto-select the best available ready/authenticated provider once loaded.
    useEffect(() => {
        if (providers.length === 0 || selectedProviderId) {
            return;
        }
        const preferred =
            providers.find((p) => p.status === 'ready' && p.auth_status === 'authenticated') ??
            providers.find((p) => p.status === 'ready') ??
            providers[0];
        if (preferred) {
            setSelectedProviderId(preferred.id);
            setSelectedDriver(preferred.driver_kind);
        }
    }, [providers, selectedProviderId]);

    const activeProvider = useMemo(() => {
        if (selectedProviderId) {
            const byId = providers.find((p) => p.id === selectedProviderId);
            if (byId) {
                return byId;
            }
        }
        return providers.find((p) => p.driver_kind === selectedDriver) ?? providers[0];
    }, [providers, selectedProviderId, selectedDriver]);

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
        const currentDriver = activeProvider?.driver_kind || selectedDriver;
        const currentProviderId = activeProvider?.id || selectedProviderId;
        if (next.driverKind === currentDriver && next.providerInstanceId === currentProviderId) {
            return;
        }
        setSelectedDriver(next.driverKind);
        setSelectedProviderId(next.providerInstanceId);
        const matched = (next.providerInstanceId ? providers.find((p) => p.id === next.providerInstanceId) : undefined) ??
            providers.find((p) => p.driver_kind === next.driverKind);
        const resolvedDefaultModel = resolveConcreteModel(matched, '');
        setSelectedModel(resolvedDefaultModel.id);
        setSelectedReasoningEffort('');
        const modes = matched?.capabilities?.runtime_modes;
        if (selectedRuntimeMode && modes && modes.length > 0 && !modes.includes(selectedRuntimeMode)) {
            setSelectedRuntimeMode(null);
        }
    }, [activeProvider, selectedDriver, selectedProviderId, providers, selectedRuntimeMode]);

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

    const handleOpenEnvironmentModal = useCallback(() => {
        dispatch(openModal({
            modalId: ModalIdentifiers.AGENT_ENVIRONMENT,
            dialogType: AgentEnvironmentModal,
            dialogProps: {},
        }));
    }, [dispatch]);

    const handleSubmit = useCallback(async () => {
        if (submitting) {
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

        const effectiveDriver = activeProvider?.driver_kind || selectedDriver;
        const resolvedModel = resolveConcreteModel(activeProvider, selectedModel);
        const supportedEfforts = getSupportedReasoningEfforts(effectiveDriver, activeProvider, resolvedModel.id);
        const effectiveEffort = selectedReasoningEffort && supportedEfforts.includes(selectedReasoningEffort) ?
            selectedReasoningEffort :
            undefined;

        // Always send the exact resolved concrete model and runtime_mode displayed in the composer
        // so server defaults cannot silently diverge from the user's visible selection.
        const res = await dispatch(createHarnessThread({
            driver_kind: effectiveDriver,
            provider_instance_id: activeProvider?.id || selectedProviderId || undefined,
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
            return;
        }

        handleDraftChange('');
        setAttachments([]);

        // Replace /agents/new so browser Back returns to the prior destination instead of an empty form.
        getHistory().replace(getAgentThreadRoute(team, res.data.id));
    }, [
        submitting,
        draft,
        attachments,
        cwdMode,
        customCwd,
        dispatch,
        activeProvider,
        selectedDriver,
        selectedProviderId,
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

    const banner = (() => {
        if (environment && (environment.status === 'suspended' || environment.status === 'degraded' || environment.status === 'error')) {
            return (
                <div className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'>
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.runner_disconnected'
                            defaultMessage='Agent runner is not connected.'
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={handleOpenEnvironmentModal}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.open_environment'
                            defaultMessage='Environment settings'
                        />
                    </button>
                </div>
            );
        }
        if (activeProvider?.auth_status === 'unauthenticated') {
            return (
                <div className='AgentCenterView__bannerStrip'>
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.provider_unauth'
                            defaultMessage='{provider} is not authenticated yet.'
                            values={{provider: activeProvider.display_name || activeProvider.driver_kind}}
                        />
                    </span>
                    <button
                        type='button'
                        className='AgentCenterView__bannerBtn'
                        onClick={handleOpenEnvironmentModal}
                    >
                        <FormattedMessage
                            id='agent_harness.center_view.configure_provider'
                            defaultMessage='Configure provider'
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
                            onClick={handleOpenEnvironmentModal}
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
                        providers={providers}
                        driverKind={currentDriverKind}
                        providerInstanceId={activeProvider?.id || selectedProviderId}
                        model={selectedModel}
                        reasoningEffort={selectedReasoningEffort}
                        runtimeMode={resolvedRuntimeMode}
                        onProviderChange={handleProviderChange}
                        onModelChange={handleModelChange}
                        onReasoningEffortChange={setSelectedReasoningEffort}
                        onRuntimeModeChange={setSelectedRuntimeMode}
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
