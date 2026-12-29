// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {useParams} from 'react-router-dom';

import {
    BullhornOutlineIcon,
    ClipboardCheckOutlineIcon,
    CreationOutlineIcon,
    PencilOutlineIcon,
    SettingsOutlineIcon,
    TableLargeIcon,
} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import type {
    AgentDriverKind,
    AgentReasoningEffort,
    AgentRuntimeMode,
    AgentSettingsModalIntent,
    AgentSettingsModalTab,
} from '@mattermost/types/agent_harness';

import {createDirectChannel} from 'mattermost-redux/actions/channels';
import {getUserByUsername} from 'mattermost-redux/actions/users';
import {getBool} from 'mattermost-redux/selectors/entities/preferences';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    createHarnessThread,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    getAgentThreadRoute,
    openAgentSettings,
} from 'actions/agent_harness';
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
} from 'components/agent_harness/composer/agent_composer';
import {
    buildComposerDraftKey,
    clearComposerDraft,
    getLastAgent,
    loadComposerDraftState,
    rememberAgent,
    setMemoryComposerDraft,
} from 'components/agent_harness/composer/composer_drafts';
import {
    updateDraftAttachments,
    uploadAttachments,
    useDraftAttachments,
} from 'components/agent_harness/composer/upload_attachments';
import {
    getProviderEligibility,
    hasSingleConfigurableProvider,
    isEnvironmentOfflineBlocking,
} from 'components/agent_harness/provider_eligibility';
import {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';
import {useServerConnectionStatus} from 'components/agent_harness/use_server_connection_status';

import {SYSTEM_AGENT_BOT_USERNAME} from 'utils/bot_description';
import {getHistory} from 'utils/browser_history';
import {Preferences} from 'utils/constants';

import type {GlobalState} from 'types/store';

import './agent_center_view.scss';

function TaskExamples({onChoose}: {onChoose: (text: string) => void}) {
    const {formatMessage} = useIntl();
    const examples = [
        {
            icon: TableLargeIcon,
            label: formatMessage({
                id: 'agent_harness.examples.payments',
                defaultMessage: 'Reconcile payments',
                description: 'Editable example for accountants comparing invoices against payments',
            }),
            prompt: formatMessage({
                id: 'agent_harness.examples.payments_prompt',
                defaultMessage: 'Compare payments with invoices using the data I provide. Show missing payments, differences in amounts and possible duplicates in a table.',
                description: 'Example inserted into the agent composer without sending',
            }),
        },
        {
            icon: ClipboardCheckOutlineIcon,
            label: formatMessage({
                id: 'agent_harness.examples.meeting',
                defaultMessage: 'Summarize a meeting',
                description: 'Editable example for a manager turning notes into next steps',
            }),
            prompt: formatMessage({
                id: 'agent_harness.examples.meeting_prompt',
                defaultMessage: 'Summarize the meeting notes. List decisions, next steps, owners and deadlines. Flag anything that still needs a decision.',
                description: 'Editable request to turn provided meeting notes into next steps',
            }),
        },
        {
            icon: BullhornOutlineIcon,
            label: formatMessage({
                id: 'agent_harness.examples.marketing',
                defaultMessage: 'Plan social posts',
                description: 'Editable example for a marketing professional',
            }),
            prompt: formatMessage({
                id: 'agent_harness.examples.marketing_prompt',
                defaultMessage: 'Draft a week of social posts. Ask me about the audience, goal and channels first. Suggest a topic and format for each post. Do not publish anything.',
                description: 'Example of planning posts without publishing to connected channels',
            }),
        },
    ];
    return (
        <div className='NewAgentThreadView__examples'>
            {examples.map(({icon: Icon, label, prompt}) => (
                <button
                    key={label}
                    className='NewAgentThreadView__example'
                    type='button'
                    onClick={() => onChoose(prompt + '\n')}
                >
                    <Icon
                        size={20}
                        aria-hidden={true}
                    />
                    <span>{label}</span>
                    <PencilOutlineIcon
                        size={15}
                        aria-hidden={true}
                    />
                </button>
            ))}
        </div>
    );
}

const NewAgentThreadView: React.FC = () => {
    const dispatch = useDispatch();
    const {formatMessage} = useIntl();
    const {team = ''} = useParams<{team?: string}>();

    const harnessEnabled = useSelector(isAgentHarnessEnabled);
    const {isOffline: serverOffline} = useServerConnectionStatus();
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

    const scopedDraftKey = useMemo(
        () => buildComposerDraftKey(currentUserId, 'new'),
        [currentUserId],
    );

    const inputRef = useRef<HTMLTextAreaElement>(null);
    const [initialDraft] = useState(() => loadComposerDraftState(scopedDraftKey));
    const [activeDraftKey, setActiveDraftKey] = useState(scopedDraftKey);
    const [draft, setDraft] = useState(initialDraft.text);
    const [lastAgent, setLastAgent] = useState(() => getLastAgent(scopedDraftKey));
    const [selectedDriver, setSelectedDriver] = useState<AgentDriverKind>(initialDraft.settings?.driver ?? 'claude');
    const [selectedProviderId, setSelectedProviderId] = useState(initialDraft.settings?.providerId ?? '');
    const [selectedModel, setSelectedModel] = useState(initialDraft.settings?.model ?? '');
    const [selectedReasoningEffort, setSelectedReasoningEffort] = useState<AgentReasoningEffort>(initialDraft.settings?.effort ?? '');
    const [selectedRuntimeMode, setSelectedRuntimeMode] = useState<AgentRuntimeMode | null>(initialDraft.settings?.runtimeMode ?? null);
    const [submitting, setSubmitting] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);
    const attachments = useDraftAttachments(scopedDraftKey);
    const [dmChannelId, setDmChannelId] = useState<string>('');
    const scopedDraftKeyRef = useRef(scopedDraftKey);
    scopedDraftKeyRef.current = scopedDraftKey;
    const draftRevisionRef = useRef(0);

    if (activeDraftKey !== scopedDraftKey) {
        draftRevisionRef.current += 1;
        setActiveDraftKey(scopedDraftKey);
        const restored = loadComposerDraftState(scopedDraftKey);
        setDraft(restored.text);
        setLastAgent(getLastAgent(scopedDraftKey));
        setSelectedDriver(restored.settings?.driver ?? 'claude');
        setSelectedProviderId(restored.settings?.providerId ?? '');
        setSelectedModel(restored.settings?.model ?? '');
        setSelectedReasoningEffort(restored.settings?.effort ?? '');
        setSelectedRuntimeMode(restored.settings?.runtimeMode ?? null);
        setErrorText(null);
        setSubmitting(false);
        setDmChannelId('');
    }

    useEffect(() => {
        if (!harnessEnabled) {
            return;
        }
        dispatch(fetchHarnessProviders());
        dispatch(fetchHarnessEnvironment());
    }, [dispatch, harnessEnabled]);

    const preferredAgent = eligibleProviders.find((p) => p.id === lastAgent) ?? eligibleProviders[0];
    useEffect(() => {
        if (!selectedProviderId && preferredAgent) {
            setSelectedProviderId(preferredAgent.id);
            setSelectedDriver(preferredAgent.driver_kind);
        }
    }, [preferredAgent, selectedProviderId]);

    const activeEligibleProvider = useMemo(() => {
        if (selectedProviderId) {
            return eligibleProviders.find((p) => p.id === selectedProviderId);
        }
        return preferredAgent;
    }, [eligibleProviders, preferredAgent, selectedProviderId]);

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
        return supported!.includes('approval-required') ? 'approval-required' : supported![0];
    }, [activeProvider, selectedRuntimeMode, serverDefaultRuntimeMode]);

    const requestedMode = selectedRuntimeMode ?? serverDefaultRuntimeMode;
    const modeUnavailable = Boolean(activeEligibleProvider && requestedMode !== resolvedRuntimeMode &&
        (selectedRuntimeMode || requestedMode === 'approval-required'));
    const modelUnavailable = Boolean(activeEligibleProvider && selectedModel && resolveConcreteModel(activeEligibleProvider, selectedModel).isLegacy);

    const draftSettings = useMemo(() => {
        const providerId = activeProvider?.id || selectedProviderId;
        if (!providerId) {
            return undefined;
        }
        return {
            providerId,
            driver: activeProvider?.driver_kind ?? selectedDriver,
            model: resolveConcreteModel(activeProvider, selectedModel).id,
            effort: selectedReasoningEffort,
            runtimeMode: modeUnavailable ? requestedMode : resolvedRuntimeMode,
        };
    }, [activeProvider, selectedProviderId, selectedDriver, selectedModel, selectedReasoningEffort, modeUnavailable, requestedMode, resolvedRuntimeMode]);

    const handleDraftChange = useCallback((next: string) => {
        draftRevisionRef.current += 1;
        setDraft(next);
        setMemoryComposerDraft(scopedDraftKey, next, draftSettings);
    }, [scopedDraftKey, draftSettings]);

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
        rememberAgent(scopedDraftKey, matched.id);
        setSelectedDriver(matched.driver_kind);
        setSelectedProviderId(matched.id);
        const resolvedDefaultModel = resolveConcreteModel(matched, '');
        setSelectedModel(resolvedDefaultModel.id);
        setSelectedReasoningEffort('');

        // Keep the user's previous policy even if the new agent cannot
        // honour it. Ask for an explicit choice before enabling Send.
        setSelectedRuntimeMode(selectedRuntimeMode ?? resolvedRuntimeMode);
    }, [eligibleProviders, selectedDriver, selectedProviderId, selectedRuntimeMode, resolvedRuntimeMode, scopedDraftKey]);

    // Quietly resolve/create the bot DM channel (without navigating) when uploading first-message files.
    const resolveBotDmChannelId = useCallback(async (expectedDraftKey: string): Promise<string> => {
        if (dmChannelId && scopedDraftKeyRef.current === expectedDraftKey) {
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
        if (resolvedId && scopedDraftKeyRef.current === expectedDraftKey) {
            setDmChannelId(resolvedId);
        }
        return resolvedId;
    }, [dmChannelId, botUserId, currentUserId, dispatch]);

    const handleAddFiles = useCallback((files: File[]) => {
        return uploadAttachments(scopedDraftKey, files, () => resolveBotDmChannelId(scopedDraftKey), formatMessage({
            id: 'agent_harness.composer.upload_failed',
            defaultMessage: 'Upload failed',
        }));
    }, [scopedDraftKey, resolveBotDmChannelId, formatMessage]);

    const handleRemoveAttachment = useCallback((id: string) => {
        updateDraftAttachments(scopedDraftKey, (prev) => prev.filter((item) => item.id !== id));
    }, [scopedDraftKey]);

    const handleOpenSettingsModal = useCallback((options?: {
        tab?: AgentSettingsModalTab;
        providerInstanceId?: string;
        intent?: AgentSettingsModalIntent;
    }) => {
        dispatch(openAgentSettings({
            section: options?.tab ?? 'providers',
            focusProviderId: options?.providerInstanceId,
            intent: options?.intent,
        }));
    }, [dispatch]);

    // A suspended managed workspace wakes transparently on submit, so only
    // offline states that need the user's attention block or show a banner.
    const workspaceOffline = isEnvironmentOfflineBlocking(environment);
    const sendBlocked = serverOffline || workspaceOffline || !activeEligibleProvider || modeUnavailable || modelUnavailable;

    const handleSubmit = useCallback(async () => {
        if (submitting || sendBlocked || !activeEligibleProvider) {
            return;
        }
        const prompt = draft.trim();
        if (!prompt) {
            return;
        }
        const readyFileIds = attachments.flatMap((file) => (file.fileId && !file.error && !file.uploading ? [file.fileId] : []));
        if (readyFileIds.length !== attachments.length) {
            return;
        }

        setSubmitting(true);
        setErrorText(null);

        const effectiveDriver = activeEligibleProvider.driver_kind;
        const resolvedModel = resolveConcreteModel(activeEligibleProvider, selectedModel);
        const supportedEfforts = getSupportedReasoningEfforts(effectiveDriver, activeEligibleProvider, resolvedModel.id);
        const effectiveEffort = selectedReasoningEffort && supportedEfforts.includes(selectedReasoningEffort) ?
            selectedReasoningEffort :
            undefined;

        const submitDraftKey = scopedDraftKey;
        const submittedRevision = draftRevisionRef.current;
        const submittedFileIds = new Set(readyFileIds);

        // Always send the exact resolved concrete model and runtime_mode displayed in the composer
        // so server defaults cannot silently diverge from the user's visible selection.
        // Always use the default workspace folder (cwd omitted / empty).
        const res = await dispatch(createHarnessThread({
            driver_kind: effectiveDriver,
            provider_instance_id: activeEligibleProvider.id,
            model: resolvedModel.id || undefined,
            reasoning_effort: effectiveEffort,
            runtime_mode: resolvedRuntimeMode,
            cwd: undefined,
            initial_prompt: prompt,
            file_ids: readyFileIds.length > 0 ? readyFileIds : undefined,
        }));

        if (scopedDraftKeyRef.current !== submitDraftKey) {
            return;
        }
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

        if (scopedDraftKeyRef.current === submitDraftKey && draftRevisionRef.current === submittedRevision) {
            clearComposerDraft(submitDraftKey);
            setDraft('');
        }
        if (submittedFileIds.size > 0) {
            updateDraftAttachments(submitDraftKey, (prev) => prev.filter((item) => !item.fileId || !submittedFileIds.has(item.fileId)));
        }

        // Replace /agents/new so browser Back returns to the prior destination instead of an empty form.
        getHistory().replace(getAgentThreadRoute(team, res.data.id));
    }, [
        submitting,
        sendBlocked,
        activeEligibleProvider,
        draft,
        attachments,
        dispatch,
        selectedModel,
        selectedReasoningEffort,
        resolvedRuntimeMode,
        scopedDraftKey,
        formatMessage,
        team,
    ]);

    if (!harnessEnabled) {
        return (
            <div className='AgentCenterView'>
                <div className='AgentCenterView__emptyState'>
                    <h2>
                        <FormattedMessage
                            id='agent_harness.center_view.disabled_title'
                            defaultMessage='Agents are disabled for this workspace'
                        />
                    </h2>
                </div>
            </div>
        );
    }

    const currentDriverKind = activeProvider?.driver_kind || selectedDriver;
    const singleConfigurableProvider = hasSingleConfigurableProvider(providers);

    const banner = (() => {
        if (serverOffline) {
            return (
                <div
                    className='AgentCenterView__bannerStrip AgentCenterView__bannerStrip--error'
                    role='status'
                    aria-live='polite'
                    data-testid='new-agent-server-offline-banner'
                >
                    <span className='AgentCenterView__bannerText'>
                        <FormattedMessage
                            id='agent_harness.center_view.server_disconnected'
                            defaultMessage='Connection lost, reconnecting…'
                        />
                    </span>
                </div>
            );
        }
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
                            defaultMessage='Connect an agent to send your first task. You can write a draft now.'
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
        if (modeUnavailable || modelUnavailable) {
            return (
                <div
                    className='AgentCenterView__bannerStrip'
                    role='alert'
                >
                    <span className='AgentCenterView__bannerText'>
                        {modeUnavailable ? (
                            <FormattedMessage
                                id='agent_harness.new_view.policy_unavailable'
                                defaultMessage='This agent does not support the previous access setting. Review the new access before sending.'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.new_view.model_unavailable'
                                defaultMessage='The model saved with this draft is unavailable. Choose another model to continue.'
                            />
                        )}
                    </span>
                    <Button
                        size='small'
                        emphasis='secondary'
                        onClick={() => {
                            if (modeUnavailable) {
                                setSelectedRuntimeMode(resolvedRuntimeMode);
                            } else {
                                handleModelChange(resolveConcreteModel(activeEligibleProvider, '').id);
                            }
                        }}
                    >
                        {modeUnavailable && resolvedRuntimeMode !== 'approval-required' ? (
                            <FormattedMessage
                                id='agent_harness.new_view.confirm_autonomy'
                                defaultMessage='Allow autonomous work'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.new_view.use_default'
                                defaultMessage='Use default'
                            />
                        )}
                    </Button>
                </div>
            );
        }
        return null;
    })();

    const sendBlockedReason = (() => {
        if (serverOffline) {
            return formatMessage({
                id: 'agent_harness.center_view.server_disconnected',
                defaultMessage: 'Connection lost, reconnecting…',
            });
        }
        if (workspaceOffline) {
            return formatMessage({
                id: 'agent_harness.center_view.workspace_disconnected',
                defaultMessage: 'Your workspace is disconnected.',
            });
        }
        if (!providersLoaded && providersError) {
            return formatMessage({
                id: 'agent_harness.providers.load_failed',
                defaultMessage: 'Couldn’t load workspace providers.',
            });
        }
        if (!providersLoaded && !activeEligibleProvider) {
            return formatMessage({
                id: 'agent_harness.providers.checking_announcement',
                defaultMessage: 'Checking providers…',
            });
        }
        if (providersLoaded && eligibleProviders.length === 0) {
            return formatMessage({
                id: 'agent_harness.new_view.connect_provider_prompt',
                defaultMessage: 'Connect an agent to send your first task. You can write a draft now.',
            });
        }
        if (selectedProviderBecameIneligible) {
            const lostName = selectedProviderRecord?.display_name || getAgentDriverDisplayName(currentDriverKind);
            return formatMessage({
                id: 'agent_harness.new_view.selected_provider_unavailable',
                defaultMessage: '{provider} is no longer ready. Choose another provider or update settings.',
            }, {provider: lostName});
        }
        if (modeUnavailable) {
            return formatMessage({
                id: 'agent_harness.new_view.policy_unavailable',
                defaultMessage: 'This agent does not support the previous access setting. Review the new access before sending.',
            });
        }
        if (modelUnavailable) {
            return formatMessage({
                id: 'agent_harness.new_view.model_unavailable',
                defaultMessage: 'The model saved with this draft is unavailable. Choose another model to continue.',
            });
        }
        return undefined;
    })();

    return (
        <div
            className='AgentCenterView'
            data-testid='new-agent-thread-view'
        >
            <header className='AgentCenterView__header'>
                <div className='AgentCenterView__headerLeft'>
                    <CreationOutlineIcon
                        size={20}
                        aria-hidden={true}
                    />
                    <span className='AgentCenterView__titleText'>
                        <FormattedMessage
                            id='agent_harness.new_view.new_task'
                            defaultMessage='New task'
                            description='Title of the screen for starting a private agent chat'
                        />
                    </span>
                </div>
                <button
                    type='button'
                    className='AgentCenterView__iconBtn'
                    onClick={() => handleOpenSettingsModal()}
                    aria-label={formatMessage({
                        id: 'agent_harness.new_view.settings',
                        defaultMessage: 'Agent settings',
                        description: 'Opens agent accounts and workspace settings',
                    })}
                    data-testid='new-agent-settings'
                >
                    <SettingsOutlineIcon size={18}/>
                </button>
            </header>

            <div className='NewAgentThreadView__stage'>
                <div className='NewAgentThreadView__box'>
                    <div className='NewAgentThreadView__hero'>
                        <h1>
                            <FormattedMessage
                                id='agent_harness.new_view.hero_title'
                                defaultMessage='How can I help?'
                                description='Welcome heading above the first agent task'
                            />
                        </h1>
                        <p>
                            <FormattedMessage
                                id='agent_harness.new_view.hero_subtitle'
                                defaultMessage='Describe the result you need. Attach a file or say where to find the data.'
                                description='How to give the agent context without assuming which services are connected'
                            />
                        </p>
                    </div>

                    <AgentComposer
                        inputRef={inputRef}
                        value={draft}
                        onChange={handleDraftChange}
                        draftKey={scopedDraftKey}
                        draftSettings={draftSettings}
                        autoFocus={true}
                        placeholder={formatMessage({
                            id: 'agent_harness.new_view.task_placeholder',
                            defaultMessage: 'Describe a task…',
                            description: 'Placeholder for the first message in an agent chat',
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
                        sendBlockedReason={sendBlockedReason}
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

                    {!draft && (
                        <TaskExamples
                            onChoose={(text) => {
                                handleDraftChange(text);
                                inputRef.current?.focus();
                            }}
                        />
                    )}
                </div>
            </div>
        </div>
    );
};

export default NewAgentThreadView;
