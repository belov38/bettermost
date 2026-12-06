// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useEffect, useMemo, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {ChevronDownIcon, ChevronRightIcon, RobotHappyIcon} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import {GenericModal} from '@mattermost/components';
import type {
    AgentDriverKind,
    AgentRuntimeMode,
    AgentThreadCreateRequest,
} from '@mattermost/types/agent_harness';

import {
    createHarnessThread,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    openAgentThread,
} from 'actions/agent_harness';
import {
    getAgentEnvironment,
    getAgentProviders,
    isAgentHarnessEnabled,
} from 'selectors/views/agent_harness';

import type {DispatchFunc} from 'types/store';

import './new_agent_thread_modal.scss';

export type Props = {
    onExited: () => void;
};

const FORM_ID = 'newAgentThreadForm';

const ALL_DRIVER_KINDS: AgentDriverKind[] = ['claude', 'codex', 'opencode'];

const ALL_RUNTIME_MODES: AgentRuntimeMode[] = [
    'approval-required',
    'auto-accept-edits',
    'auto',
    'full-access',
];

const NewAgentThreadModal: React.FC<Props> = ({onExited}) => {
    const dispatch = useDispatch<DispatchFunc>();
    const {formatMessage} = useIntl();

    const enabled = useSelector(isAgentHarnessEnabled);
    const providers = useSelector(getAgentProviders);
    const environment = useSelector(getAgentEnvironment);

    const [selectedDriver, setSelectedDriver] = useState<AgentDriverKind | ''>('');
    const [selectedProviderId, setSelectedProviderId] = useState<string>('');
    const [selectedModel, setSelectedModel] = useState<string>('');
    const [runtimeMode, setRuntimeMode] = useState<AgentRuntimeMode | ''>('');
    const [cwd, setCwd] = useState<string>('');
    const [title, setTitle] = useState<string>('');
    const [initialPrompt, setInitialPrompt] = useState<string>('');
    const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);
    const [didInitProvider, setDidInitProvider] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    useEffect(() => {
        if (!enabled) {
            return;
        }
        dispatch(fetchHarnessProviders());
        dispatch(fetchHarnessEnvironment());
    }, [dispatch, enabled]);

    // Pick the first ready provider once providers load, leaving model and runtimeMode
    // empty so the thread inherits provider/server defaults unless explicitly overridden.
    if (!didInitProvider && providers.length > 0) {
        const preferred = providers.find((p) => p.enabled && p.status === 'ready') ?? providers[0];
        setDidInitProvider(true);
        setSelectedDriver(preferred.driver_kind);
        setSelectedProviderId(preferred.id);
    }

    const readyProviders = useMemo(
        () => providers.filter((p) => p.enabled && p.status === 'ready'),
        [providers],
    );

    const activeProvider = useMemo(() => {
        if (selectedProviderId) {
            const byId = providers.find((p) => p.id === selectedProviderId);
            if (byId) {
                return byId;
            }
        }
        if (selectedDriver) {
            return providers.find((p) => p.driver_kind === selectedDriver);
        }
        return readyProviders[0] ?? providers[0];
    }, [providers, readyProviders, selectedProviderId, selectedDriver]);

    const availableRuntimeModes = useMemo<AgentRuntimeMode[]>(() => {
        const supported = activeProvider?.capabilities?.runtime_modes;
        if (supported && supported.length > 0) {
            return supported;
        }
        return ALL_RUNTIME_MODES;
    }, [activeProvider]);

    if (!enabled) {
        return null;
    }

    const handleProviderChange = (value: string) => {
        const matchedProvider = providers.find((p) => p.id === value || p.driver_kind === value);
        if (matchedProvider) {
            setSelectedDriver(matchedProvider.driver_kind);
            setSelectedProviderId(matchedProvider.id);
            setSelectedModel('');
            const supportedModes = matchedProvider.capabilities?.runtime_modes;
            if (runtimeMode && supportedModes && supportedModes.length > 0 && !supportedModes.includes(runtimeMode)) {
                setRuntimeMode('');
            }
        } else {
            setSelectedDriver(value as AgentDriverKind);
            setSelectedProviderId('');
            setSelectedModel('');
        }
    };

    const submitThread = async () => {
        if (submitting) {
            return;
        }
        setSubmitting(true);
        setErrorMessage(null);

        const req: AgentThreadCreateRequest = {};
        if (selectedDriver) {
            req.driver_kind = selectedDriver;
        }
        if (selectedProviderId) {
            req.provider_instance_id = selectedProviderId;
        }
        if (selectedModel) {
            req.model = selectedModel;
        }
        if (runtimeMode) {
            req.runtime_mode = runtimeMode;
        }
        const trimmedCwd = cwd.trim();
        if (trimmedCwd) {
            req.cwd = trimmedCwd;
        }
        const trimmedTitle = title.trim();
        if (trimmedTitle) {
            req.title = trimmedTitle;
        }
        const trimmedPrompt = initialPrompt.trim();
        if (trimmedPrompt) {
            req.initial_prompt = trimmedPrompt;
        }

        const res = await dispatch(createHarnessThread(req));
        if (res.error || !res.data) {
            setSubmitting(false);
            setErrorMessage(
                (res.error as {message?: string})?.message ||
                formatMessage({
                    id: 'agent_harness.new_thread.create_error',
                    defaultMessage: 'Failed to create agent thread. Please try again.',
                }),
            );
            return;
        }

        await dispatch(openAgentThread(res.data));
        setSubmitting(false);
        onExited();
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        submitThread();
    };

    const handlePromptKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            submitThread();
        }
    };

    const runtimeModeLabel = (mode: AgentRuntimeMode): string => {
        switch (mode) {
        case 'approval-required':
            return formatMessage({id: 'agent_harness.runtime_mode.approval_required', defaultMessage: 'Approval required'});
        case 'auto-accept-edits':
            return formatMessage({id: 'agent_harness.runtime_mode.auto_accept_edits', defaultMessage: 'Auto-accept edits'});
        case 'auto':
            return formatMessage({id: 'agent_harness.runtime_mode.auto', defaultMessage: 'Auto'});
        case 'full-access':
            return formatMessage({id: 'agent_harness.runtime_mode.full_access', defaultMessage: 'Full access'});
        default:
            return mode;
        }
    };

    const providerSelectValue = activeProvider ? activeProvider.id : (selectedDriver || ALL_DRIVER_KINDS[0]);
    const defaultModelLabel = formatMessage({
        id: 'agent_harness.new_thread.provider_default_model',
        defaultMessage: 'Provider default',
    });
    const serverDefaultModeLabel = formatMessage({
        id: 'agent_harness.new_thread.server_default_mode',
        defaultMessage: 'Server default',
    });
    const cwdPlaceholder = environment?.workspace_root || '/workspace';
    const formatProviderOption = (name: string, status: string) => `${name} (${status})`;
    const showSingleProviderIdentity = providers.length === 1 && Boolean(activeProvider);

    const footerContent = (
        <div className='NewAgentThreadModal__footer'>
            <Button
                type='button'
                emphasis='tertiary'
                size='medium'
                onClick={onExited}
                disabled={submitting}
                data-testid='new-agent-thread-cancel-btn'
            >
                <FormattedMessage
                    id='agent_harness.new_thread.cancel'
                    defaultMessage='Cancel'
                />
            </Button>
            <Button
                type='submit'
                form={FORM_ID}
                emphasis='primary'
                size='medium'
                disabled={submitting}
                data-testid='new-agent-thread-submit-btn'
            >
                {submitting ? (
                    <FormattedMessage
                        id='agent_harness.new_thread.creating'
                        defaultMessage='Creating...'
                    />
                ) : (
                    <FormattedMessage
                        id='agent_harness.new_thread.create'
                        defaultMessage='Start Thread'
                    />
                )}
            </Button>
        </div>
    );

    return (
        <GenericModal
            id='newAgentThreadModal'
            className='NewAgentThreadModal'
            modalHeaderText={
                <span className='NewAgentThreadModal__headerTitle'>
                    <RobotHappyIcon size={20}/>
                    <FormattedMessage
                        id='agent_harness.new_thread.title'
                        defaultMessage='New Agent Thread'
                    />
                </span>
            }
            footerContent={footerContent}
            onExited={onExited}
            compassDesign={true}
            autoCloseOnConfirmButton={false}
            enforceFocus={true}
        >
            <form
                id={FORM_ID}
                className='NewAgentThreadModal__form'
                onSubmit={handleSubmit}
                data-testid='new-agent-thread-modal'
            >
                {errorMessage && (
                    <div
                        className='NewAgentThreadModal__error'
                        role='alert'
                        data-testid='new-agent-thread-error'
                    >
                        {errorMessage}
                    </div>
                )}

                <div className='NewAgentThreadModal__field'>
                    <label
                        htmlFor='newAgentThreadPrompt'
                        className='NewAgentThreadModal__label'
                    >
                        <FormattedMessage
                            id='agent_harness.new_thread.first_message'
                            defaultMessage='First message (optional)'
                        />
                    </label>
                    <textarea
                        id='newAgentThreadPrompt'
                        className='form-control NewAgentThreadModal__textarea'
                        rows={4}
                        autoFocus={true}
                        value={initialPrompt}
                        onChange={(e) => setInitialPrompt(e.target.value)}
                        onKeyDown={handlePromptKeyDown}
                        placeholder={formatMessage({
                            id: 'agent_harness.new_thread.prompt_placeholder',
                            defaultMessage: 'Describe what you want the agent to work on...',
                        })}
                        disabled={submitting}
                        data-testid='new-agent-thread-prompt-input'
                    />
                </div>

                {showSingleProviderIdentity && activeProvider ? (
                    <div
                        className='NewAgentThreadModal__providerIdentity'
                        data-testid='new-agent-thread-provider-identity'
                    >
                        <span className='NewAgentThreadModal__label'>
                            <FormattedMessage
                                id='agent_harness.new_thread.provider'
                                defaultMessage='Provider'
                            />
                        </span>
                        <span className='NewAgentThreadModal__providerPill'>
                            {formatProviderOption(activeProvider.display_name || activeProvider.driver_kind, activeProvider.status)}
                        </span>
                    </div>
                ) : (
                    <div className='NewAgentThreadModal__field'>
                        <label
                            htmlFor='newAgentThreadProvider'
                            className='NewAgentThreadModal__label'
                        >
                            <FormattedMessage
                                id='agent_harness.new_thread.provider'
                                defaultMessage='Provider'
                            />
                        </label>
                        <select
                            id='newAgentThreadProvider'
                            className='form-control'
                            value={providerSelectValue}
                            onChange={(e) => handleProviderChange(e.target.value)}
                            disabled={submitting}
                            data-testid='new-agent-thread-provider-select'
                        >
                            {providers.length > 0 ? (
                                providers.map((prov) => (
                                    <option
                                        key={prov.id}
                                        value={prov.id}
                                    >
                                        {formatProviderOption(prov.display_name || prov.driver_kind, prov.status)}
                                    </option>
                                ))
                            ) : (
                                ALL_DRIVER_KINDS.map((kind) => (
                                    <option
                                        key={kind}
                                        value={kind}
                                    >
                                        {kind}
                                    </option>
                                ))
                            )}
                        </select>
                    </div>
                )}

                <div className='NewAgentThreadModal__advanced'>
                    <button
                        type='button'
                        className='NewAgentThreadModal__advancedToggle'
                        aria-expanded={advancedOpen}
                        aria-controls='newAgentThreadAdvancedPanel'
                        onClick={() => setAdvancedOpen((open) => !open)}
                        data-testid='new-agent-thread-advanced-toggle'
                    >
                        {advancedOpen ? <ChevronDownIcon size={16}/> : <ChevronRightIcon size={16}/>}
                        <FormattedMessage
                            id='agent_harness.new_thread.advanced_options'
                            defaultMessage='Advanced options'
                        />
                    </button>

                    {advancedOpen && (
                        <div
                            id='newAgentThreadAdvancedPanel'
                            className='NewAgentThreadModal__advancedPanel'
                            data-testid='new-agent-thread-advanced-panel'
                        >
                            <div className='NewAgentThreadModal__row'>
                                <div className='NewAgentThreadModal__field'>
                                    <label
                                        htmlFor='newAgentThreadModel'
                                        className='NewAgentThreadModal__label'
                                    >
                                        <FormattedMessage
                                            id='agent_harness.new_thread.model'
                                            defaultMessage='Model'
                                        />
                                    </label>
                                    <select
                                        id='newAgentThreadModel'
                                        className='form-control'
                                        value={selectedModel}
                                        onChange={(e) => setSelectedModel(e.target.value)}
                                        disabled={submitting}
                                        data-testid='new-agent-thread-model-select'
                                    >
                                        <option value=''>
                                            {defaultModelLabel}
                                        </option>
                                        {(activeProvider?.models ?? []).map((m) => (
                                            <option
                                                key={m.id}
                                                value={m.id}
                                            >
                                                {m.display_name || m.id}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div className='NewAgentThreadModal__field'>
                                    <label
                                        htmlFor='newAgentThreadRuntimeMode'
                                        className='NewAgentThreadModal__label'
                                    >
                                        <FormattedMessage
                                            id='agent_harness.new_thread.runtime_mode'
                                            defaultMessage='Runtime Mode'
                                        />
                                    </label>
                                    <select
                                        id='newAgentThreadRuntimeMode'
                                        className='form-control'
                                        value={runtimeMode}
                                        onChange={(e) => setRuntimeMode(e.target.value as AgentRuntimeMode | '')}
                                        disabled={submitting}
                                        data-testid='new-agent-thread-runtime-mode-select'
                                    >
                                        <option value=''>
                                            {serverDefaultModeLabel}
                                        </option>
                                        {availableRuntimeModes.map((mode) => (
                                            <option
                                                key={mode}
                                                value={mode}
                                            >
                                                {runtimeModeLabel(mode)}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </div>

                            <div className='NewAgentThreadModal__field'>
                                <label
                                    htmlFor='newAgentThreadCwd'
                                    className='NewAgentThreadModal__label'
                                >
                                    <FormattedMessage
                                        id='agent_harness.new_thread.cwd'
                                        defaultMessage='Working Directory (optional)'
                                    />
                                </label>
                                <input
                                    id='newAgentThreadCwd'
                                    type='text'
                                    className='form-control'
                                    value={cwd}
                                    onChange={(e) => setCwd(e.target.value)}
                                    placeholder={cwdPlaceholder}
                                    disabled={submitting}
                                    data-testid='new-agent-thread-cwd-input'
                                />
                            </div>

                            <div className='NewAgentThreadModal__field'>
                                <label
                                    htmlFor='newAgentThreadTitle'
                                    className='NewAgentThreadModal__label'
                                >
                                    <FormattedMessage
                                        id='agent_harness.new_thread.thread_title'
                                        defaultMessage='Title (optional)'
                                    />
                                </label>
                                <input
                                    id='newAgentThreadTitle'
                                    type='text'
                                    className='form-control'
                                    value={title}
                                    onChange={(e) => setTitle(e.target.value)}
                                    placeholder={formatMessage({
                                        id: 'agent_harness.new_thread.title_placeholder',
                                        defaultMessage: 'e.g. Fix checkout tests',
                                    })}
                                    disabled={submitting}
                                    data-testid='new-agent-thread-title-input'
                                />
                            </div>
                        </div>
                    )}
                </div>
            </form>
        </GenericModal>
    );
};

export default NewAgentThreadModal;
