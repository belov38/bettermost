// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    ArrowUpIcon,
    ChevronDownIcon,
    CloseIcon,
    CreationOutlineIcon,
    LockOutlineIcon,
    PaperclipIcon,
    PencilOutlineIcon,
    SendIcon,
    TuneIcon,
} from '@mattermost/compass-icons/components';
import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentReasoningEffort,
    AgentRuntimeMode,
} from '@mattermost/types/agent_harness';

import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';

import './agent_composer.scss';

export type AgentComposerAttachment = {
    id: string;
    fileId?: string;
    name: string;
    size?: number;
    uploading?: boolean;
    error?: string;
};

export type Props = {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    autoFocus?: boolean;
    disabled?: boolean;
    providers: AgentProviderInstance[];
    driverKind: AgentDriverKind;
    providerInstanceId?: string;
    model: string;
    reasoningEffort?: AgentReasoningEffort;
    runtimeMode: AgentRuntimeMode | '';
    onProviderChange: (next: {driverKind: AgentDriverKind; providerInstanceId: string}) => void;
    onModelChange: (model: string) => void;
    onReasoningEffortChange?: (effort: AgentReasoningEffort) => void;
    onRuntimeModeChange: (mode: AgentRuntimeMode) => void;
    settingsLocked?: boolean;
    isRunning?: boolean;
    isStopping?: boolean;
    isSubmitting?: boolean;
    isSteering?: boolean;
    supportsSteer?: boolean;
    onSubmit: () => void;
    onSteer?: () => void;
    onStop?: () => void;
    attachments?: AgentComposerAttachment[];
    onAddFiles?: (files: File[]) => void;
    onRemoveAttachment?: (id: string) => void;
    pendingRequestDrawer?: React.ReactNode;
    banner?: React.ReactNode;
    footnoteLeft?: React.ReactNode;
    footnoteRight?: React.ReactNode;
    errorText?: string | null;
    feedbackText?: string | null;
    sendOnCtrlEnter?: boolean;
    allowEmptyWithAttachments?: boolean;
    testIdPrefix?: string;
};

const ALL_DRIVER_KINDS: AgentDriverKind[] = ['claude', 'codex', 'opencode'];
const DEFAULT_EFFORTS_BY_DRIVER: Record<AgentDriverKind, AgentReasoningEffort[]> = {
    claude: ['low', 'medium', 'high', 'max'],
    codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    opencode: [],
};

export function getSupportedReasoningEfforts(
    driverKind: AgentDriverKind,
    provider: AgentProviderInstance | undefined,
    modelId: string,
): AgentReasoningEffort[] {
    if (driverKind === 'opencode') {
        return [];
    }
    const models = provider?.models ?? [];
    const selectedModel = modelId ?
        models.find((m) => m.id === modelId) :
        (models.find((m) => m.is_default) ?? models[0]);

    if (selectedModel) {
        const reported = selectedModel.supported_efforts;
        return reported && reported.length > 0 ? (reported as AgentReasoningEffort[]) : [];
    }

    if (models.length === 0 && (driverKind === 'claude' || driverKind === 'codex')) {
        return DEFAULT_EFFORTS_BY_DRIVER[driverKind];
    }
    return [];
}
const ORDERED_RUNTIME_MODES: AgentRuntimeMode[] = [
    'full-access',
    'auto',
    'auto-accept-edits',
    'approval-required',
];
const NARROW_PANE_BREAKPOINT = 520;
const MAX_TEXTAREA_HEIGHT = 220;

function formatFileSize(bytes?: number): string {
    if (!bytes || bytes <= 0) {
        return '';
    }
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const RuntimeModeIcon: React.FC<{mode: AgentRuntimeMode; size?: number}> = ({mode, size = 14}) => {
    switch (mode) {
    case 'full-access':
        return (
            <svg
                width={size}
                height={size}
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='2'
                strokeLinecap='round'
                strokeLinejoin='round'
                aria-hidden='true'
                className='AgentComposer__modeIcon'
            >
                <rect
                    width='18'
                    height='11'
                    x='3'
                    y='11'
                    rx='2'
                    ry='2'
                />
                <path d='M7 11V7a5 5 0 0 1 9.9-1'/>
            </svg>
        );
    case 'auto':
        return (
            <CreationOutlineIcon
                size={size}
                className='AgentComposer__modeIcon'
            />
        );
    case 'auto-accept-edits':
        return (
            <PencilOutlineIcon
                size={size}
                className='AgentComposer__modeIcon'
            />
        );
    case 'approval-required':
    default:
        return (
            <LockOutlineIcon
                size={size}
                className='AgentComposer__modeIcon'
            />
        );
    }
};

const AgentComposer: React.FC<Props> = ({
    value,
    onChange,
    placeholder,
    autoFocus = false,
    disabled = false,
    providers,
    driverKind,
    providerInstanceId,
    model,
    reasoningEffort = '',
    runtimeMode,
    onProviderChange,
    onModelChange,
    onReasoningEffortChange,
    onRuntimeModeChange,
    settingsLocked = false,
    isRunning = false,
    isStopping = false,
    isSubmitting = false,
    isSteering = false,
    supportsSteer = false,
    onSubmit,
    onSteer,
    onStop,
    attachments = [],
    onAddFiles,
    onRemoveAttachment,
    pendingRequestDrawer,
    banner,
    footnoteLeft,
    footnoteRight,
    errorText,
    feedbackText,
    sendOnCtrlEnter = false,
    allowEmptyWithAttachments = false,
    testIdPrefix = 'agent-composer',
}) => {
    const {formatMessage} = useIntl();
    const cardRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
    const settingsPopoverRef = useRef<HTMLDivElement | null>(null);

    const [isFocused, setIsFocused] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [isNarrowPane, setIsNarrowPane] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);

    const activeProvider = useMemo(() => {
        if (providerInstanceId) {
            const byId = providers.find((p) => p.id === providerInstanceId);
            if (byId) {
                return byId;
            }
        }
        return providers.find((p) => p.driver_kind === driverKind) ?? providers[0];
    }, [providers, providerInstanceId, driverKind]);

    const effectiveDriverKind: AgentDriverKind = activeProvider?.driver_kind || driverKind;

    const availableRuntimeModes = useMemo<AgentRuntimeMode[]>(() => {
        const reported = activeProvider?.capabilities?.runtime_modes;
        if (reported && reported.length > 0) {
            const reportedSet = new Set(reported);
            const ordered = ORDERED_RUNTIME_MODES.filter((m) => reportedSet.has(m));
            for (const m of reported) {
                if (!ordered.includes(m)) {
                    ordered.push(m);
                }
            }
            return ordered;
        }
        return ORDERED_RUNTIME_MODES;
    }, [activeProvider]);

    const effectiveRuntimeMode: AgentRuntimeMode = useMemo(() => {
        if (runtimeMode && availableRuntimeModes.includes(runtimeMode)) {
            return runtimeMode;
        }
        if (availableRuntimeModes.includes('full-access')) {
            return 'full-access';
        }
        return availableRuntimeModes[0] || 'full-access';
    }, [runtimeMode, availableRuntimeModes]);

    const providerDisplayName = activeProvider?.display_name || getAgentDriverDisplayName(effectiveDriverKind);

    useEffect(() => {
        const el = cardRef.current;
        if (!el || typeof ResizeObserver === 'undefined') {
            return undefined;
        }
        const update = (width: number) => {
            if (width > 0) {
                setIsNarrowPane(width < NARROW_PANE_BREAKPOINT);
            }
        };
        update(el.getBoundingClientRect().width);
        const ro = new ResizeObserver((entries) => {
            for (const entry of entries) {
                update(entry.contentRect.width);
            }
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    useEffect(() => {
        const ta = textareaRef.current;
        if (!ta) {
            return;
        }
        ta.style.height = 'auto';
        const nextHeight = Math.min(ta.scrollHeight, MAX_TEXTAREA_HEIGHT);
        ta.style.height = `${Math.max(40, nextHeight)}px`;
    }, [value]);

    useEffect(() => {
        if (settingsLocked) {
            setSettingsOpen(false);
        }
    }, [settingsLocked]);

    // Move keyboard focus into the narrow settings popover on open and handle outside Escape/click.
    useEffect(() => {
        if (!isNarrowPane || !settingsOpen || settingsLocked) {
            return undefined;
        }
        const popover = settingsPopoverRef.current;
        if (popover) {
            const firstFocusable = popover.querySelector<HTMLElement>('select:not(:disabled), button:not(:disabled)');
            firstFocusable?.focus();
        }
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                setSettingsOpen(false);
                settingsBtnRef.current?.focus();
            }
        };
        const onMouseDown = (e: MouseEvent) => {
            const target = e.target as Node | null;
            if (
                target &&
                !settingsPopoverRef.current?.contains(target) &&
                !settingsBtnRef.current?.contains(target)
            ) {
                setSettingsOpen(false);
            }
        };
        document.addEventListener('keydown', onKeyDown);
        document.addEventListener('mousedown', onMouseDown);
        return () => {
            document.removeEventListener('keydown', onKeyDown);
            document.removeEventListener('mousedown', onMouseDown);
        };
    }, [isNarrowPane, settingsOpen, settingsLocked]);

    const runtimeModeLabel = useCallback((mode: AgentRuntimeMode): string => {
        switch (mode) {
        case 'full-access':
            return formatMessage({id: 'agent_harness.runtime_mode.full_access', defaultMessage: 'Full access'});
        case 'auto':
            return formatMessage({id: 'agent_harness.runtime_mode.auto', defaultMessage: 'Auto'});
        case 'auto-accept-edits':
            return formatMessage({id: 'agent_harness.runtime_mode.auto_accept_edits', defaultMessage: 'Auto-accept edits'});
        case 'approval-required':
            return formatMessage({id: 'agent_harness.runtime_mode.supervised', defaultMessage: 'Supervised'});
        default:
            return mode;
        }
    }, [formatMessage]);

    const hasUploadingAttachment = attachments.some((a) => a.uploading);
    const hasUploadedAttachments = attachments.some((a) => Boolean(a.fileId) && !a.error);
    const trimmedValue = value.trim();
    const canSendIdle = !disabled && !isSubmitting && !hasUploadingAttachment && (
        trimmedValue.length > 0 || (allowEmptyWithAttachments && hasUploadedAttachments)
    );
    const canSteerNow = isRunning && supportsSteer && Boolean(onSteer) && !disabled && !isSteering && trimmedValue.length > 0;

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) {
            return;
        }
        if (e.key !== 'Enter') {
            return;
        }
        if (isRunning) {
            if ((e.metaKey || e.ctrlKey) && canSteerNow && onSteer) {
                e.preventDefault();
                onSteer();
            }
            return;
        }
        if (sendOnCtrlEnter) {
            if ((e.metaKey || e.ctrlKey) && canSendIdle) {
                e.preventDefault();
                onSubmit();
            }
            return;
        }
        if (!e.shiftKey && !e.altKey) {
            e.preventDefault();
            if (canSendIdle) {
                onSubmit();
            }
        }
    };

    const handleProviderSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
        const val = e.target.value;
        const matched = providers.find((p) => p.id === val || p.driver_kind === val);
        if (matched) {
            onProviderChange({driverKind: matched.driver_kind, providerInstanceId: matched.id});
            return;
        }
        onProviderChange({driverKind: val as AgentDriverKind, providerInstanceId: ''});
    };

    const handleRuntimeSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
        const nextMode = e.target.value as AgentRuntimeMode;
        if (nextMode) {
            onRuntimeModeChange(nextMode);
        }
    };

    const handleAttachClick = () => {
        fileInputRef.current?.click();
    };

    const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files ? Array.from(e.target.files) : [];
        if (files.length > 0 && onAddFiles) {
            onAddFiles(files);
        }
        e.target.value = '';
    };

    const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
        if (!onAddFiles) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(false);
        const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
        if (files.length > 0) {
            onAddFiles(files);
        }
    };

    const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
        if (!onAddFiles) {
            return;
        }
        if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            e.stopPropagation();
            if (!isDragOver) {
                setIsDragOver(true);
            }
        }
    };

    const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
        if (!cardRef.current?.contains(e.relatedTarget as Node | null)) {
            setIsDragOver(false);
        }
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
        if (!onAddFiles) {
            return;
        }
        const items = e.clipboardData?.files ? Array.from(e.clipboardData.files) : [];
        if (items.length > 0) {
            e.preventDefault();
            onAddFiles(items);
        }
    };

    let defaultPlaceholder = formatMessage({
        id: 'agent_harness.composer.placeholder',
        defaultMessage: 'Ask {provider} anything...',
    }, {provider: providerDisplayName});
    if (isRunning) {
        defaultPlaceholder = supportsSteer ? formatMessage({
            id: 'agent_harness.composer.steer_placeholder',
            defaultMessage: 'Send a follow-up to steer {provider}...',
        }, {provider: providerDisplayName}) : formatMessage({
            id: 'agent_harness.composer.working_placeholder',
            defaultMessage: '{provider} is working... Draft your next message',
        }, {provider: providerDisplayName});
    }

    const providerSelectValue = activeProvider ? activeProvider.id : driverKind;
    const defaultModelLabel = formatMessage({
        id: 'agent_harness.composer.default_model',
        defaultMessage: 'Default model',
    });
    const singleProviderStatic = providers.length === 1 && Boolean(activeProvider);

    const selectedModelObj = useMemo(() => {
        const models = activeProvider?.models ?? [];
        if (model) {
            return models.find((m) => m.id === model);
        }
        return models.find((m) => m.is_default) ?? models[0];
    }, [activeProvider, model]);

    const availableEfforts = useMemo<AgentReasoningEffort[]>(
        () => getSupportedReasoningEfforts(effectiveDriverKind, activeProvider, model),
        [effectiveDriverKind, activeProvider, model],
    );

    const effortLabel = useCallback((effort: AgentReasoningEffort): string => {
        switch (effort) {
        case '':
            return formatMessage({id: 'agent_harness.effort.default', defaultMessage: 'Default effort'});
        case 'none':
            return formatMessage({id: 'agent_harness.effort.none', defaultMessage: 'None'});
        case 'minimal':
            return formatMessage({id: 'agent_harness.effort.minimal', defaultMessage: 'Minimal'});
        case 'low':
            return formatMessage({id: 'agent_harness.effort.low', defaultMessage: 'Low'});
        case 'medium':
            return formatMessage({id: 'agent_harness.effort.medium', defaultMessage: 'Medium'});
        case 'high':
            return formatMessage({id: 'agent_harness.effort.high', defaultMessage: 'High'});
        case 'xhigh':
            return formatMessage({id: 'agent_harness.effort.xhigh', defaultMessage: 'Extra high'});
        case 'max':
            return formatMessage({id: 'agent_harness.effort.max', defaultMessage: 'Max'});
        case 'ultra':
            return formatMessage({id: 'agent_harness.effort.ultra', defaultMessage: 'Ultra'});
        default:
            return effort;
        }
    }, [formatMessage]);

    const effectiveEffortValue: AgentReasoningEffort = (reasoningEffort && availableEfforts.includes(reasoningEffort)) ?
        reasoningEffort :
        '';

    const selectedEffortDisplay = useMemo(() => {
        if (effectiveEffortValue) {
            return effortLabel(effectiveEffortValue);
        }
        if (selectedModelObj?.default_effort) {
            return effortLabel(selectedModelObj.default_effort as AgentReasoningEffort);
        }
        return formatMessage({id: 'agent_harness.effort.short_default', defaultMessage: 'Effort'});
    }, [effectiveEffortValue, selectedModelObj, effortLabel, formatMessage]);

    const selectedModelDisplay = useMemo(() => {
        if (!model) {
            return defaultModelLabel;
        }
        const found = (activeProvider?.models ?? []).find((m) => m.id === model);
        return found?.display_name || model;
    }, [model, activeProvider, defaultModelLabel]);

    const renderSettingsControls = (stacked: boolean) => (
        <div
            className={classNames('AgentComposer__controlsGroup', {
                'AgentComposer__controlsGroup--stacked': stacked,
            })}
        >
            {singleProviderStatic && activeProvider ? (
                <span
                    className='AgentComposer__control AgentComposer__control--static'
                    data-testid={`${testIdPrefix}-provider-static`}
                >
                    <AgentProviderIcon
                        driverKind={effectiveDriverKind}
                        size={15}
                        className='AgentComposer__providerIcon'
                    />
                    <span className='AgentComposer__controlLabel'>{providerDisplayName}</span>
                </span>
            ) : (
                <label className='AgentComposer__control AgentComposer__selectWrap'>
                    <AgentProviderIcon
                        driverKind={effectiveDriverKind}
                        size={15}
                        className='AgentComposer__providerIcon'
                    />
                    <span className='AgentComposer__controlLabel'>{providerDisplayName}</span>
                    <ChevronDownIcon
                        size={13}
                        className='AgentComposer__chevron'
                    />
                    <select
                        className='AgentComposer__selectOverlay'
                        value={providerSelectValue}
                        onChange={handleProviderSelect}
                        disabled={disabled || settingsLocked}
                        aria-label={formatMessage({
                            id: 'agent_harness.composer.provider_label',
                            defaultMessage: 'AI provider',
                        })}
                        data-testid={`${testIdPrefix}-provider`}
                    >
                        {providers.length > 0 ? (
                            providers.map((prov) => (
                                <option
                                    key={prov.id}
                                    value={prov.id}
                                >
                                    {prov.display_name || getAgentDriverDisplayName(prov.driver_kind)}
                                </option>
                            ))
                        ) : (
                            ALL_DRIVER_KINDS.map((kind) => (
                                <option
                                    key={kind}
                                    value={kind}
                                >
                                    {getAgentDriverDisplayName(kind)}
                                </option>
                            ))
                        )}
                    </select>
                </label>
            )}

            <label className='AgentComposer__control AgentComposer__selectWrap'>
                <span className='AgentComposer__controlLabel'>{selectedModelDisplay}</span>
                <ChevronDownIcon
                    size={13}
                    className='AgentComposer__chevron'
                />
                <select
                    className='AgentComposer__selectOverlay'
                    value={model}
                    onChange={(e) => onModelChange(e.target.value)}
                    disabled={disabled || settingsLocked}
                    aria-label={formatMessage({
                        id: 'agent_harness.composer.model_label',
                        defaultMessage: 'AI model',
                    })}
                    data-testid={`${testIdPrefix}-model`}
                >
                    <option value=''>{defaultModelLabel}</option>
                    {(activeProvider?.models ?? []).map((m) => (
                        <option
                            key={m.id}
                            value={m.id}
                        >
                            {m.display_name || m.id}
                        </option>
                    ))}
                    {model && !(activeProvider?.models ?? []).some((m) => m.id === model) && (
                        <option value={model}>{model}</option>
                    )}
                </select>
            </label>

            {availableEfforts.length > 0 && onReasoningEffortChange && (
                <label className='AgentComposer__control AgentComposer__selectWrap'>
                    <span className='AgentComposer__controlLabel'>{selectedEffortDisplay}</span>
                    <ChevronDownIcon
                        size={13}
                        className='AgentComposer__chevron'
                    />
                    <select
                        className='AgentComposer__selectOverlay'
                        value={effectiveEffortValue}
                        onChange={(e) => onReasoningEffortChange(e.target.value as AgentReasoningEffort)}
                        disabled={disabled || settingsLocked}
                        aria-label={formatMessage({
                            id: 'agent_harness.composer.effort_label',
                            defaultMessage: 'Reasoning effort',
                        })}
                        data-testid={`${testIdPrefix}-effort`}
                    >
                        <option value=''>{effortLabel('')}</option>
                        {availableEfforts.map((eff) => (
                            <option
                                key={eff}
                                value={eff}
                            >
                                {effortLabel(eff)}
                            </option>
                        ))}
                    </select>
                </label>
            )}

            {!stacked && (
                <span
                    className='AgentComposer__divider'
                    aria-hidden='true'
                />
            )}

            <label className='AgentComposer__control AgentComposer__selectWrap'>
                <RuntimeModeIcon
                    mode={effectiveRuntimeMode}
                    size={14}
                />
                <span className='AgentComposer__controlLabel'>{runtimeModeLabel(effectiveRuntimeMode)}</span>
                <ChevronDownIcon
                    size={13}
                    className='AgentComposer__chevron'
                />
                <select
                    className='AgentComposer__selectOverlay'
                    value={effectiveRuntimeMode}
                    onChange={handleRuntimeSelect}
                    disabled={disabled || settingsLocked}
                    aria-label={formatMessage({
                        id: 'agent_harness.composer.runtime_mode_label',
                        defaultMessage: 'Access mode',
                    })}
                    data-testid={`${testIdPrefix}-runtime-mode`}
                >
                    {availableRuntimeModes.map((mode) => (
                        <option
                            key={mode}
                            value={mode}
                        >
                            {runtimeModeLabel(mode)}
                        </option>
                    ))}
                </select>
            </label>
        </div>
    );

    return (
        <div
            className='AgentComposer'
            data-testid={testIdPrefix}
        >
            {banner && (
                <div className='AgentComposer__banner'>
                    {banner}
                </div>
            )}

            {isNarrowPane && settingsOpen && !settingsLocked && (
                <div
                    ref={settingsPopoverRef}
                    className='AgentComposer__settingsPopover'
                    role='dialog'
                    aria-label={formatMessage({
                        id: 'agent_harness.composer.settings_popover',
                        defaultMessage: 'Agent execution settings',
                    })}
                    data-testid={`${testIdPrefix}-settings-popover`}
                >
                    <div className='AgentComposer__settingsPopoverHdr'>
                        <span>
                            <FormattedMessage
                                id='agent_harness.composer.settings_title'
                                defaultMessage='Agent settings'
                            />
                        </span>
                        <button
                            type='button'
                            className='AgentComposer__popoverClose'
                            onClick={() => {
                                setSettingsOpen(false);
                                settingsBtnRef.current?.focus();
                            }}
                            aria-label={formatMessage({
                                id: 'agent_harness.composer.close_settings',
                                defaultMessage: 'Close settings',
                            })}
                        >
                            <CloseIcon size={14}/>
                        </button>
                    </div>
                    {renderSettingsControls(true)}
                </div>
            )}

            {pendingRequestDrawer && (
                <div className='AgentComposer__drawer'>
                    {pendingRequestDrawer}
                </div>
            )}

            <div
                ref={cardRef}
                className={classNames('AgentComposer__card', {
                    'AgentComposer__card--focused': isFocused,
                    'AgentComposer__card--dragOver': isDragOver,
                    'AgentComposer__card--narrow': isNarrowPane,
                    'AgentComposer__card--withDrawer': Boolean(pendingRequestDrawer),
                })}
                onDrop={handleDrop}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
            >
                {attachments.length > 0 && (
                    <div
                        className='AgentComposer__files'
                        data-testid={`${testIdPrefix}-attachments`}
                    >
                        {attachments.map((file) => (
                            <span
                                key={file.id}
                                className={classNames('AgentComposer__fileChip', {
                                    'AgentComposer__fileChip--error': Boolean(file.error),
                                    'AgentComposer__fileChip--uploading': Boolean(file.uploading),
                                })}
                            >
                                <PaperclipIcon size={13}/>
                                <span
                                    className='AgentComposer__fileName'
                                    title={file.error || file.name}
                                >
                                    {file.name}
                                </span>
                                {file.uploading && (
                                    <span className='AgentComposer__fileMeta'>
                                        <FormattedMessage
                                            id='agent_harness.composer.uploading'
                                            defaultMessage='Uploading...'
                                        />
                                    </span>
                                )}
                                {!file.uploading && file.error && (
                                    <span className='AgentComposer__fileMeta AgentComposer__fileMeta--error'>
                                        {file.error}
                                    </span>
                                )}
                                {!file.uploading && !file.error && file.size && (
                                    <span className='AgentComposer__fileMeta'>
                                        {formatFileSize(file.size)}
                                    </span>
                                )}
                                {onRemoveAttachment && (
                                    <button
                                        type='button'
                                        className='AgentComposer__fileRemove'
                                        onClick={() => onRemoveAttachment(file.id)}
                                        aria-label={formatMessage({
                                            id: 'agent_harness.composer.remove_file',
                                            defaultMessage: 'Remove {name}',
                                        }, {name: file.name})}
                                    >
                                        <CloseIcon size={12}/>
                                    </button>
                                )}
                            </span>
                        ))}
                    </div>
                )}

                <div className='AgentComposer__inputWrap'>
                    <textarea
                        ref={textareaRef}
                        className='AgentComposer__textarea'
                        rows={1}
                        autoFocus={autoFocus}
                        value={value}
                        onChange={(e) => onChange(e.target.value)}
                        onKeyDown={handleKeyDown}
                        onPaste={handlePaste}
                        onFocus={() => setIsFocused(true)}
                        onBlur={() => setIsFocused(false)}
                        placeholder={placeholder || defaultPlaceholder}
                        disabled={disabled}
                        aria-label={placeholder || defaultPlaceholder}
                        data-testid={`${testIdPrefix}-input`}
                    />
                </div>

                {onAddFiles && (
                    <input
                        ref={fileInputRef}
                        type='file'
                        multiple={true}
                        hidden={true}
                        style={{display: 'none'}}
                        className='AgentComposer__fileInput'
                        onChange={handleFileInputChange}
                        tabIndex={-1}
                        aria-hidden='true'
                        data-testid={`${testIdPrefix}-file-input`}
                    />
                )}

                <div className='AgentComposer__bar'>
                    <div className='AgentComposer__left'>
                        {onAddFiles && (
                            <button
                                type='button'
                                className='AgentComposer__iconBtn'
                                onClick={handleAttachClick}
                                disabled={disabled}
                                title={isRunning ?
                                    formatMessage({
                                        id: 'agent_harness.composer.attach_next_turn',
                                        defaultMessage: 'Attach files (sent with next turn)',
                                    }) :
                                    formatMessage({
                                        id: 'agent_harness.composer.attach',
                                        defaultMessage: 'Attach files',
                                    })}
                                aria-label={formatMessage({
                                    id: 'agent_harness.composer.attach',
                                    defaultMessage: 'Attach files',
                                })}
                                data-testid={`${testIdPrefix}-attach-btn`}
                            >
                                <PaperclipIcon size={16}/>
                            </button>
                        )}

                        {(() => {
                            if (settingsLocked) {
                                return (
                                    <div className='AgentComposer__lockedRow'>
                                        <span
                                            className='AgentComposer__control AgentComposer__control--locked'
                                            title={formatMessage({
                                                id: 'agent_harness.composer.settings_locked',
                                                defaultMessage: 'Execution settings are locked while a run is active.',
                                            })}
                                            data-testid={`${testIdPrefix}-locked-summary`}
                                        >
                                            <AgentProviderIcon
                                                driverKind={effectiveDriverKind}
                                                size={14}
                                                className='AgentComposer__providerIcon'
                                            />
                                            <span>{providerDisplayName}</span>
                                            <span className='AgentComposer__dotSep'>{'·'}</span>
                                            <span>{selectedModelDisplay}</span>
                                            {effectiveEffortValue && (
                                                <>
                                                    <span className='AgentComposer__dotSep'>{'·'}</span>
                                                    <span>{effortLabel(effectiveEffortValue)}</span>
                                                </>
                                            )}
                                        </span>
                                        <span
                                            className='AgentComposer__control AgentComposer__control--locked'
                                            data-testid={`${testIdPrefix}-runtime-badge`}
                                        >
                                            <RuntimeModeIcon
                                                mode={effectiveRuntimeMode}
                                                size={13}
                                            />
                                            <span>{runtimeModeLabel(effectiveRuntimeMode)}</span>
                                        </span>
                                    </div>
                                );
                            }
                            if (isNarrowPane) {
                                return (
                                    <div className='AgentComposer__narrowRow'>
                                        <button
                                            ref={settingsBtnRef}
                                            type='button'
                                            className='AgentComposer__control'
                                            aria-expanded={settingsOpen}
                                            onClick={() => setSettingsOpen((prev) => !prev)}
                                            data-testid={`${testIdPrefix}-settings-trigger`}
                                        >
                                            <AgentProviderIcon
                                                driverKind={effectiveDriverKind}
                                                size={14}
                                                className='AgentComposer__providerIcon'
                                            />
                                            <span>{providerDisplayName}</span>
                                            <TuneIcon size={13}/>
                                            <ChevronDownIcon size={13}/>
                                        </button>
                                    </div>
                                );
                            }
                            return renderSettingsControls(false);
                        })()}
                    </div>

                    <div className='AgentComposer__right'>
                        {isRunning ? (
                            <>
                                {supportsSteer && onSteer && (
                                    <button
                                        type='button'
                                        className='AgentComposer__steerBtn'
                                        disabled={!canSteerNow}
                                        onClick={onSteer}
                                        title={formatMessage({
                                            id: 'agent_harness.composer.steer_tooltip',
                                            defaultMessage: 'Send follow-up instruction to current run (Cmd/Ctrl+Enter)',
                                        })}
                                        data-testid={`${testIdPrefix}-steer-btn`}
                                    >
                                        <SendIcon size={13}/>
                                        <FormattedMessage
                                            id='agent_harness.composer.steer'
                                            defaultMessage='Steer'
                                        />
                                    </button>
                                )}
                                {onStop && (
                                    <button
                                        type='button'
                                        className='AgentComposer__stopBtn'
                                        disabled={isStopping}
                                        onClick={onStop}
                                        aria-label={isStopping ?
                                            formatMessage({id: 'agent_harness.composer.stopping', defaultMessage: 'Stopping...'}) :
                                            formatMessage({id: 'agent_harness.composer.stop', defaultMessage: 'Stop generation'})}
                                        title={formatMessage({
                                            id: 'agent_harness.composer.stop',
                                            defaultMessage: 'Stop generation',
                                        })}
                                        data-testid={`${testIdPrefix}-stop-btn`}
                                    >
                                        <span
                                            className='AgentComposer__stopSquare'
                                            aria-hidden='true'
                                        />
                                    </button>
                                )}
                            </>
                        ) : (
                            <button
                                type='button'
                                className='AgentComposer__sendBtn'
                                disabled={!canSendIdle}
                                onClick={onSubmit}
                                aria-label={formatMessage({
                                    id: 'agent_harness.composer.send',
                                    defaultMessage: 'Send message',
                                })}
                                title={sendOnCtrlEnter ?
                                    formatMessage({id: 'agent_harness.composer.send_ctrl_enter', defaultMessage: 'Send (Cmd/Ctrl+Enter)'}) :
                                    formatMessage({id: 'agent_harness.composer.send_enter', defaultMessage: 'Send (Enter)'})}
                                data-testid={`${testIdPrefix}-send-btn`}
                            >
                                <ArrowUpIcon size={17}/>
                            </button>
                        )}
                    </div>
                </div>
            </div>

            {errorText && (
                <div
                    className='AgentComposer__feedback AgentComposer__feedback--error'
                    role='alert'
                    data-testid={`${testIdPrefix}-error`}
                >
                    {errorText}
                </div>
            )}

            {feedbackText && !errorText && (
                <div
                    className='AgentComposer__feedback AgentComposer__feedback--success'
                    role='status'
                    data-testid={`${testIdPrefix}-feedback`}
                >
                    {feedbackText}
                </div>
            )}

            {(footnoteLeft || footnoteRight) && (
                <div className='AgentComposer__footnote'>
                    <span>{footnoteLeft}</span>
                    <span>{footnoteRight}</span>
                </div>
            )}
        </div>
    );
};

export default AgentComposer;
