// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    AlertOutlineIcon,
    ArrowUpIcon,
    ChevronDownIcon,
    CloseIcon,
    LockOutlineIcon,
    PaperclipIcon,
    PlaylistCheckIcon,
    SendIcon,
    ShieldOutlineIcon,
    TuneIcon,
} from '@mattermost/compass-icons/components';
import type {
    AgentDriverKind,
    AgentInteractionMode,
    AgentProviderInstance,
    AgentRuntimeMode,
} from '@mattermost/types/agent_harness';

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
    runtimeMode: AgentRuntimeMode | '';
    interactionMode: AgentInteractionMode;
    allowServerDefaultRuntimeMode?: boolean;
    onProviderChange: (next: {driverKind: AgentDriverKind; providerInstanceId: string}) => void;
    onModelChange: (model: string) => void;
    onRuntimeModeChange: (mode: AgentRuntimeMode | '') => void;
    onInteractionModeChange: (mode: AgentInteractionMode) => void;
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
    banner?: React.ReactNode;
    footnoteLeft?: React.ReactNode;
    footnoteRight?: React.ReactNode;
    errorText?: string | null;
    feedbackText?: string | null;
    workspaceLabel?: string;
    sendOnCtrlEnter?: boolean;
    allowEmptyWithAttachments?: boolean;
    testIdPrefix?: string;
};

const ALL_DRIVER_KINDS: AgentDriverKind[] = ['codex', 'claude', 'opencode'];
const DEFAULT_RUNTIME_MODES: AgentRuntimeMode[] = [
    'approval-required',
    'auto-accept-edits',
    'auto',
    'full-access',
];
const NARROW_PANE_BREAKPOINT = 560;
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
    runtimeMode,
    interactionMode,
    allowServerDefaultRuntimeMode = false,
    onProviderChange,
    onModelChange,
    onRuntimeModeChange,
    onInteractionModeChange,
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
    banner,
    footnoteLeft,
    footnoteRight,
    errorText,
    feedbackText,
    workspaceLabel,
    sendOnCtrlEnter = false,
    allowEmptyWithAttachments = false,
    testIdPrefix = 'agent-composer',
}) => {
    const {formatMessage} = useIntl();
    const cardRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const settingsBtnRef = useRef<HTMLButtonElement | null>(null);

    const [isFocused, setIsFocused] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [isNarrowPane, setIsNarrowPane] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [pendingFullAccess, setPendingFullAccess] = useState(false);

    const activeProvider = useMemo(() => {
        if (providerInstanceId) {
            const byId = providers.find((p) => p.id === providerInstanceId);
            if (byId) {
                return byId;
            }
        }
        return providers.find((p) => p.driver_kind === driverKind) ?? providers[0];
    }, [providers, providerInstanceId, driverKind]);

    const availableRuntimeModes = useMemo<AgentRuntimeMode[]>(() => {
        const reported = activeProvider?.capabilities?.runtime_modes;
        if (reported && reported.length > 0) {
            return reported;
        }
        return DEFAULT_RUNTIME_MODES;
    }, [activeProvider]);

    const supportsPlanMode = Boolean(activeProvider?.capabilities?.supports_plan_mode);
    const isPlanActive = interactionMode === 'plan';
    const isFullAccess = runtimeMode === 'full-access';
    const providerDisplayName = activeProvider?.display_name || driverKind;
    const providerAuthStatus = activeProvider?.auth_status;
    const providerStatus = activeProvider?.status;

    // Container-width responsive detection (desktop split panes / zoom can be narrower than phones).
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

    // Auto-grow textarea height smoothly without covering transcript.
    useEffect(() => {
        const ta = textareaRef.current;
        if (!ta) {
            return;
        }
        ta.style.height = 'auto';
        const nextHeight = Math.min(ta.scrollHeight, MAX_TEXTAREA_HEIGHT);
        ta.style.height = `${Math.max(44, nextHeight)}px`;
    }, [value]);

    // Close popovers when Escape is pressed or settings lock during active run.
    useEffect(() => {
        if (settingsLocked) {
            setSettingsOpen(false);
            setPendingFullAccess(false);
        }
    }, [settingsLocked]);

    const runtimeModeLabel = useCallback((mode: AgentRuntimeMode): string => {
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
            // While running, Enter inserts a newline so a finished run never silently changes Enter's meaning.
            // Cmd/Ctrl+Enter explicitly triggers Steer when supported.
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
        const nextMode = e.target.value as AgentRuntimeMode | '';
        if (nextMode === 'full-access' && runtimeMode !== 'full-access') {
            setPendingFullAccess(true);
            return;
        }
        setPendingFullAccess(false);
        onRuntimeModeChange(nextMode);
    };

    const confirmFullAccess = () => {
        setPendingFullAccess(false);
        onRuntimeModeChange('full-access');
    };

    const cancelFullAccess = () => {
        setPendingFullAccess(false);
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
        defaultMessage: 'Message {provider}...',
    }, {provider: providerDisplayName});
    if (isRunning) {
        defaultPlaceholder = supportsSteer ? formatMessage({
            id: 'agent_harness.composer.steer_placeholder',
            defaultMessage: 'Write a follow-up instruction to steer {provider}...',
        }, {provider: providerDisplayName}) : formatMessage({
            id: 'agent_harness.composer.working_placeholder',
            defaultMessage: '{provider} is working... Draft your next message here',
        }, {provider: providerDisplayName});
    }

    const providerSelectValue = activeProvider ? activeProvider.id : driverKind;
    const defaultModelLabel = formatMessage({
        id: 'agent_harness.composer.provider_default_model',
        defaultMessage: 'Provider default',
    });
    const serverDefaultModeLabel = formatMessage({
        id: 'agent_harness.composer.server_default_mode',
        defaultMessage: 'Server default',
    });
    const singleProviderStatic = providers.length === 1 && Boolean(activeProvider);

    const statusDotClass = classNames('AgentComposer__statusDot', {
        'AgentComposer__statusDot--ready': providerStatus === 'ready' && providerAuthStatus !== 'unauthenticated',
        'AgentComposer__statusDot--warn': providerAuthStatus === 'unauthenticated' || providerStatus === 'error',
    });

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
                    className='AgentComposer__pill AgentComposer__pill--static'
                    data-testid={`${testIdPrefix}-provider-static`}
                >
                    <span className={statusDotClass}/>
                    <span>{providerDisplayName}</span>
                </span>
            ) : (
                <label className='AgentComposer__selectWrap'>
                    <span className={statusDotClass}/>
                    <select
                        className='AgentComposer__select'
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
                                    {prov.display_name || prov.driver_kind}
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
                    <ChevronDownIcon
                        size={13}
                        className='AgentComposer__chevron'
                    />
                </label>
            )}

            <label className='AgentComposer__selectWrap'>
                <select
                    className='AgentComposer__select'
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
                <ChevronDownIcon
                    size={13}
                    className='AgentComposer__chevron'
                />
            </label>

            <label
                className={classNames('AgentComposer__selectWrap', {
                    'AgentComposer__selectWrap--fullAccess': isFullAccess,
                })}
            >
                {isFullAccess ? (
                    <AlertOutlineIcon
                        size={13}
                        className='AgentComposer__modeIcon'
                    />
                ) : (
                    <ShieldOutlineIcon
                        size={13}
                        className='AgentComposer__modeIcon'
                    />
                )}
                <select
                    className='AgentComposer__select'
                    value={runtimeMode}
                    onChange={handleRuntimeSelect}
                    disabled={disabled || settingsLocked}
                    aria-label={formatMessage({
                        id: 'agent_harness.composer.runtime_mode_label',
                        defaultMessage: 'Access mode',
                    })}
                    data-testid={`${testIdPrefix}-runtime-mode`}
                >
                    {allowServerDefaultRuntimeMode && (
                        <option value=''>{serverDefaultModeLabel}</option>
                    )}
                    {availableRuntimeModes.map((mode) => (
                        <option
                            key={mode}
                            value={mode}
                        >
                            {runtimeModeLabel(mode)}
                        </option>
                    ))}
                </select>
                <ChevronDownIcon
                    size={13}
                    className='AgentComposer__chevron'
                />
            </label>

            {supportsPlanMode && (
                <button
                    type='button'
                    className={classNames('AgentComposer__pill AgentComposer__planBtn', {
                        'AgentComposer__planBtn--active': isPlanActive,
                    })}
                    aria-pressed={isPlanActive}
                    disabled={disabled || settingsLocked}
                    onClick={() => onInteractionModeChange(isPlanActive ? 'default' : 'plan')}
                    data-testid={`${testIdPrefix}-plan-toggle`}
                >
                    <PlaylistCheckIcon size={13}/>
                    <FormattedMessage
                        id='agent_harness.composer.plan'
                        defaultMessage='Plan'
                    />
                </button>
            )}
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

            {pendingFullAccess && (
                <div
                    className='AgentComposer__confirmPopover'
                    role='dialog'
                    aria-label={formatMessage({
                        id: 'agent_harness.composer.full_access_dialog_label',
                        defaultMessage: 'Confirm Full access mode',
                    })}
                    data-testid={`${testIdPrefix}-full-access-confirm`}
                >
                    <div className='AgentComposer__confirmTitle'>
                        <AlertOutlineIcon size={15}/>
                        <FormattedMessage
                            id='agent_harness.composer.full_access_title'
                            defaultMessage='Switch to Full access?'
                        />
                    </div>
                    <p className='AgentComposer__confirmBody'>
                        <FormattedMessage
                            id='agent_harness.composer.full_access_body'
                            defaultMessage='{provider} will run commands and edit files inside {workspace} without asking for per-action approval.'
                            values={{
                                provider: <strong>{providerDisplayName}</strong>,
                                workspace: <code>{workspaceLabel || '/workspace'}</code>,
                            }}
                        />
                    </p>
                    <div className='AgentComposer__confirmActions'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            onClick={cancelFullAccess}
                            data-testid={`${testIdPrefix}-full-access-cancel`}
                        >
                            <FormattedMessage
                                id='agent_harness.composer.cancel'
                                defaultMessage='Cancel'
                            />
                        </button>
                        <button
                            type='button'
                            className='btn btn-xs AgentComposer__confirmDangerBtn'
                            onClick={confirmFullAccess}
                            data-testid={`${testIdPrefix}-full-access-apply`}
                        >
                            <FormattedMessage
                                id='agent_harness.composer.full_access_apply'
                                defaultMessage='Enable Full access'
                            />
                        </button>
                    </div>
                </div>
            )}

            {isNarrowPane && settingsOpen && !settingsLocked && (
                <div
                    className='AgentComposer__settingsPopover'
                    role='dialog'
                    aria-label={formatMessage({
                        id: 'agent_harness.composer.settings_popover',
                        defaultMessage: 'Agent execution settings',
                    })}
                    onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                            setSettingsOpen(false);
                            settingsBtnRef.current?.focus();
                        }
                    }}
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

            <div
                ref={cardRef}
                className={classNames('AgentComposer__card', {
                    'AgentComposer__card--focused': isFocused,
                    'AgentComposer__card--dragOver': isDragOver,
                    'AgentComposer__card--narrow': isNarrowPane,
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
                                            className='AgentComposer__pill AgentComposer__pill--locked'
                                            title={formatMessage({
                                                id: 'agent_harness.composer.settings_locked',
                                                defaultMessage: 'Execution settings are locked while a run is active.',
                                            })}
                                            data-testid={`${testIdPrefix}-locked-summary`}
                                        >
                                            <LockOutlineIcon size={12}/>
                                            <span>{providerDisplayName}</span>
                                            <span className='AgentComposer__dotSep'>{'·'}</span>
                                            <span>{selectedModelDisplay}</span>
                                        </span>
                                        {isFullAccess && (
                                            <span
                                                className='AgentComposer__pill AgentComposer__pill--fullAccess'
                                                data-testid={`${testIdPrefix}-full-access-badge`}
                                            >
                                                <AlertOutlineIcon size={13}/>
                                                <FormattedMessage
                                                    id='agent_harness.runtime_mode.full_access'
                                                    defaultMessage='Full access'
                                                />
                                            </span>
                                        )}
                                    </div>
                                );
                            }
                            if (isNarrowPane) {
                                return (
                                    <div className='AgentComposer__narrowRow'>
                                        <button
                                            ref={settingsBtnRef}
                                            type='button'
                                            className='AgentComposer__pill AgentComposer__pill--soft'
                                            aria-expanded={settingsOpen}
                                            onClick={() => setSettingsOpen((prev) => !prev)}
                                            data-testid={`${testIdPrefix}-settings-trigger`}
                                        >
                                            <TuneIcon size={13}/>
                                            <span>{providerDisplayName}</span>
                                            <span className='AgentComposer__dotSep'>{'·'}</span>
                                            <FormattedMessage
                                                id='agent_harness.composer.settings'
                                                defaultMessage='Settings'
                                            />
                                            <ChevronDownIcon size={13}/>
                                        </button>
                                        {isFullAccess && (
                                            <span
                                                className='AgentComposer__pill AgentComposer__pill--fullAccess'
                                                data-testid={`${testIdPrefix}-full-access-badge`}
                                            >
                                                <AlertOutlineIcon size={13}/>
                                                <FormattedMessage
                                                    id='agent_harness.runtime_mode.full_access'
                                                    defaultMessage='Full access'
                                                />
                                            </span>
                                        )}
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
                                            defaultMessage: 'Send text instruction to current run (Cmd/Ctrl+Enter)',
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
                                        data-testid={`${testIdPrefix}-stop-btn`}
                                    >
                                        <span
                                            className='AgentComposer__stopSquare'
                                            aria-hidden='true'
                                        />
                                        {isStopping ? (
                                            <FormattedMessage
                                                id='agent_harness.composer.stopping'
                                                defaultMessage='Stopping...'
                                            />
                                        ) : (
                                            <FormattedMessage
                                                id='agent_harness.composer.stop'
                                                defaultMessage='Stop'
                                            />
                                        )}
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
                                <ArrowUpIcon size={18}/>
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
