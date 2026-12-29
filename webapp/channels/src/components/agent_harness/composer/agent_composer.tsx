// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {
    ArrowUpIcon,
    CloseIcon,
    CreationOutlineIcon,
    LockOutlineIcon,
    PaperclipIcon,
    PencilOutlineIcon,
    SendIcon,
    SettingsOutlineIcon,
    TuneIcon,
} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import {GenericModal} from '@mattermost/components';
import {WithTooltip} from '@mattermost/shared/components/tooltip';
import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentProviderModel,
    AgentReasoningEffort,
    AgentRuntimeMode,
} from '@mattermost/types/agent_harness';

import {filterEligibleProviders} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';

import AttachmentChips from './attachment_chips';
import {
    type DebouncedDraftSaver,
    type DraftSettings,
    createDebouncedDraftSaver,
} from './composer_drafts';
import ComposerProviderMenu from './composer_provider_menu';
import ComposerSelect, {type ComposerSelectOption} from './composer_select';
import {type PreparedAttachmentFiles, prepareFilesForAttachment} from './image_compression';
import {
    createPastedTextFile,
    isMacPlatform,
    isPasteAsTextShortcut,
    pastedTextDisposition,
} from './text_paste';

import './agent_composer.scss';

export const AGENT_CITE_EVENT = 'bettermost:agent-cite';

export type AgentCiteEventDetail = {
    quote: string;
    sourceId?: string;
};

export function formatCitationBlockquote(quote: string): string {
    const trimmed = quote.trim();
    if (!trimmed) {
        return '';
    }
    const quoted = trimmed.
        split(/\r?\n/).
        map((line) => (line.trim().length > 0 ? `> ${line}` : '>')).
        join('\n');
    return `${quoted}\n\n`;
}

export function isAutonomousRuntimeMode(mode: AgentRuntimeMode | '' | undefined): boolean {
    return mode === 'full-access' || mode === 'auto' || mode === 'auto-accept-edits';
}

const AUTONOMOUS_MODE_PRIORITY: AgentRuntimeMode[] = [
    'full-access',
    'auto',
    'auto-accept-edits',
];

/**
 * Collapses technical runtime modes into two calm Cowork choices ("Autonomous"
 * and "Ask first") while preserving exact provider-supported wire values.
 */
export function getCoworkRuntimeModes(
    availableModes: readonly AgentRuntimeMode[],
): {
    options: AgentRuntimeMode[];
    preferredAutonomous: AgentRuntimeMode | null;
} {
    const preferredAutonomous = AUTONOMOUS_MODE_PRIORITY.find((m) => availableModes.includes(m)) ?? null;
    const options: AgentRuntimeMode[] = [];
    if (preferredAutonomous) {
        options.push(preferredAutonomous);
    }
    if (availableModes.includes('approval-required')) {
        options.push('approval-required');
    }
    if (options.length === 0) {
        return {
            options: availableModes.length > 0 ? [...availableModes] : ['full-access', 'approval-required'],
            preferredAutonomous: availableModes.find(isAutonomousRuntimeMode) ?? null,
        };
    }
    return {options, preferredAutonomous};
}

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
    inputRef?: React.RefObject<HTMLTextAreaElement | null>;
    disabled?: boolean;
    sendBlocked?: boolean;
    sendBlockedReason?: string;
    providers: AgentProviderInstance[];
    currentProvider?: AgentProviderInstance | null;
    driverKind: AgentDriverKind;
    providerInstanceId?: string;
    model: string;
    reasoningEffort?: AgentReasoningEffort;
    runtimeMode: AgentRuntimeMode | '';
    onProviderChange: (next: {driverKind: AgentDriverKind; providerInstanceId: string}) => void;
    onManageProviders?: () => void;
    onModelChange: (model: string) => void;
    onReasoningEffortChange?: (effort: AgentReasoningEffort) => void;
    onRuntimeModeChange: (mode: AgentRuntimeMode) => void;
    settingsLocked?: boolean;
    settingsBusy?: boolean;
    isRunning?: boolean;
    isStopping?: boolean;
    isSubmitting?: boolean;
    isSteering?: boolean;
    supportsSteer?: boolean;
    onSubmit: () => void;
    onSteer?: () => void;
    onQueue?: () => void;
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
    draftKey?: string;
    draftSettings?: DraftSettings;
    testIdPrefix?: string;
};

const DEFAULT_EFFORTS_BY_DRIVER: Record<AgentDriverKind, AgentReasoningEffort[]> = {
    claude: ['low', 'medium', 'high', 'max'],
    codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    opencode: [],
    antigravity: [],
    acp: [],
};

export type ResolvedConcreteModel = {
    id: string;
    displayName: string;
    isEmptyCatalogFallback: boolean;
    isLegacy: boolean;
};

export function getDeduplicatedProviderModels(provider: AgentProviderInstance | undefined): AgentProviderModel[] {
    const raw = provider?.models ?? [];
    const seen = new Set<string>();
    const deduped: AgentProviderModel[] = [];
    for (const item of raw) {
        if (!item?.id || seen.has(item.id)) {
            continue;
        }
        seen.add(item.id);
        deduped.push(item);
    }
    return deduped;
}

export function resolveConcreteModel(
    provider: AgentProviderInstance | undefined,
    explicitModel: string,
): ResolvedConcreteModel {
    const models = getDeduplicatedProviderModels(provider);
    if (explicitModel) {
        const matched = models.find((m) => m.id === explicitModel);
        if (matched) {
            return {
                id: matched.id,
                displayName: matched.display_name || matched.id,
                isEmptyCatalogFallback: false,
                isLegacy: false,
            };
        }
        return {
            id: explicitModel,
            displayName: explicitModel,
            isEmptyCatalogFallback: false,
            isLegacy: true,
        };
    }

    const defaultModel = models.find((m) => m.is_default) ?? models[0];
    if (defaultModel) {
        return {
            id: defaultModel.id,
            displayName: defaultModel.display_name || defaultModel.id,
            isEmptyCatalogFallback: false,
            isLegacy: false,
        };
    }

    return {
        id: '',
        displayName: '',
        isEmptyCatalogFallback: true,
        isLegacy: false,
    };
}

export function getSupportedReasoningEfforts(
    driverKind: AgentDriverKind,
    provider: AgentProviderInstance | undefined,
    modelId: string,
): AgentReasoningEffort[] {
    if (driverKind === 'opencode') {
        return [];
    }
    const models = getDeduplicatedProviderModels(provider);
    const resolved = resolveConcreteModel(provider, modelId);
    const selectedModel = resolved.id ?
        models.find((m) => m.id === resolved.id) :
        (models.find((m) => m.is_default) ?? models[0]);

    if (selectedModel) {
        const reported = selectedModel.supported_efforts;
        if (!reported || reported.length === 0) {
            return [];
        }
        const seen = new Set<string>();
        const deduped: AgentReasoningEffort[] = [];
        for (const eff of reported) {
            if (eff && !seen.has(eff)) {
                seen.add(eff);
                deduped.push(eff as AgentReasoningEffort);
            }
        }
        return deduped;
    }

    if (models.length === 0 && (driverKind === 'claude' || driverKind === 'codex')) {
        return DEFAULT_EFFORTS_BY_DRIVER[driverKind];
    }
    return [];
}

export function resolveConcreteDefaultEffort(
    driverKind: AgentDriverKind,
    provider: AgentProviderInstance | undefined,
    modelId: string,
): AgentReasoningEffort {
    const supported = getSupportedReasoningEfforts(driverKind, provider, modelId);
    if (supported.length === 0) {
        return '';
    }
    const models = getDeduplicatedProviderModels(provider);
    const resolved = resolveConcreteModel(provider, modelId);
    const selectedModel = resolved.id ? models.find((m) => m.id === resolved.id) : undefined;
    const rawDefault = (selectedModel?.default_effort || '') as AgentReasoningEffort;
    if (rawDefault && supported.includes(rawDefault)) {
        return rawDefault;
    }
    return '';
}
const ORDERED_RUNTIME_MODES: AgentRuntimeMode[] = [
    'full-access',
    'auto',
    'auto-accept-edits',
    'approval-required',
];
const MAX_TEXTAREA_HEIGHT = 220;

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

const ComposerActionTooltip: React.FC<{
    tooltip: string;
    disabled: boolean;
    testId?: string;
    children: React.ReactElement;
}> = ({tooltip, disabled: isDisabled, testId, children}) => (
    <WithTooltip title={tooltip}>
        <span
            className={classNames('AgentComposer__tooltipWrap', {
                'AgentComposer__tooltipWrap--disabled': isDisabled,
            })}
            data-testid={testId}

            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WithTooltip's useFocus only fires on its cloned child; when the inner button is disabled it cannot receive focus, so this wrapper makes the disabled reason tooltip keyboard-accessible
            tabIndex={isDisabled ? 0 : undefined}
        >
            {children}
        </span>
    </WithTooltip>
);

const AgentComposer: React.FC<Props> = ({
    value,
    onChange,
    placeholder,
    autoFocus = false,
    inputRef,
    disabled = false,
    sendBlocked = false,
    sendBlockedReason,
    providers,
    currentProvider,
    driverKind,
    providerInstanceId,
    model,
    reasoningEffort = '',
    runtimeMode,
    onProviderChange,
    onManageProviders,
    onModelChange,
    onReasoningEffortChange,
    onRuntimeModeChange,
    settingsLocked = false,
    settingsBusy = false,
    isRunning = false,
    isStopping = false,
    isSubmitting = false,
    isSteering = false,
    supportsSteer = false,
    onSubmit,
    onSteer,
    onQueue,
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
    draftKey,
    draftSettings,
    testIdPrefix = 'agent-composer',
}) => {
    const {formatMessage} = useIntl();
    const cardRef = useRef<HTMLDivElement | null>(null);
    const internalInputRef = useRef<HTMLTextAreaElement | null>(null);
    const textareaRef = inputRef ?? internalInputRef;
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const [isFocused, setIsFocused] = useState(false);
    const [isDragOver, setIsDragOver] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [openMenuId, setOpenMenuId] = useState<'provider' | 'model' | 'effort' | 'runtime' | null>(null);
    const [composerNotice, setComposerNotice] = useState<string | null>(null);
    const [skippedFiles, setSkippedFiles] = useState<PreparedAttachmentFiles['warnings']>([]);
    const [preparingFilesCount, setPreparingFilesCount] = useState(0);

    const valueRef = useRef(value);
    valueRef.current = value;
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onAddFilesRef = useRef(onAddFiles);
    onAddFilesRef.current = onAddFiles;
    const disabledRef = useRef(disabled);
    disabledRef.current = disabled;
    const draftKeyRef = useRef(draftKey);
    draftKeyRef.current = draftKey;
    const isMountedRef = useRef(true);
    const preparingSessionRef = useRef(0);
    const shiftHeldRef = useRef(false);
    const bypassNextPasteAtRef = useRef(0);
    const noticeTimerRef = useRef<number | null>(null);
    const activeDraftKeyRef = useRef<string | undefined>(draftKey);
    const prevDraftValueRef = useRef<string>(value);
    const prevSettingsRef = useRef(draftSettings);
    const draftSaverRef = useRef<DebouncedDraftSaver | null>(null);
    if (!draftSaverRef.current) {
        draftSaverRef.current = createDebouncedDraftSaver();
    }

    const eligibleProviders = useMemo(() => filterEligibleProviders(providers), [providers]);

    const activeProvider = useMemo(() => {
        if (currentProvider !== undefined) {
            return currentProvider ?? undefined;
        }
        if (providerInstanceId) {
            // Never silently substitute another eligible provider when an explicit provider ID is missing,
            // otherwise the menu marks the replacement checked and clicking it becomes a no-op.
            return providers.find((p) => p.id === providerInstanceId);
        }
        if (driverKind) {
            const byDriver = eligibleProviders.filter((p) => p.driver_kind === driverKind);
            return byDriver.length === 1 ? byDriver[0] : undefined;
        }
        return undefined;
    }, [currentProvider, providers, eligibleProviders, providerInstanceId, driverKind]);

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

    const coworkRuntimeModes = useMemo(
        () => getCoworkRuntimeModes(availableRuntimeModes),
        [availableRuntimeModes],
    );

    const selectedCoworkRuntimeMode: AgentRuntimeMode = useMemo(() => {
        if (effectiveRuntimeMode === 'approval-required' && coworkRuntimeModes.options.includes('approval-required')) {
            return 'approval-required';
        }
        if (isAutonomousRuntimeMode(effectiveRuntimeMode) && coworkRuntimeModes.preferredAutonomous) {
            return coworkRuntimeModes.preferredAutonomous;
        }
        return effectiveRuntimeMode;
    }, [effectiveRuntimeMode, coworkRuntimeModes]);

    const providerDisplayName = activeProvider?.display_name || getAgentDriverDisplayName(effectiveDriverKind);

    const showNotice = useCallback((text: string) => {
        if (noticeTimerRef.current !== null) {
            window.clearTimeout(noticeTimerRef.current);
        }
        setComposerNotice(text);
        noticeTimerRef.current = window.setTimeout(() => {
            setComposerNotice(null);
            noticeTimerRef.current = null;
        }, 5500);
    }, []);

    useEffect(() => {
        return () => {
            if (noticeTimerRef.current !== null) {
                window.clearTimeout(noticeTimerRef.current);
            }
        };
    }, []);

    // Debounced per-thread draft persistence when a scoped draftKey is provided.
    // Parent owns draft restoration and clearing after send succeeds; AgentComposer
    // flushes pending writes for the previous key on switch and never writes the
    // previous thread's text into a newly switched draftKey.
    useEffect(() => {
        const saver = draftSaverRef.current;
        if (activeDraftKeyRef.current !== draftKey) {
            saver?.flush();
            activeDraftKeyRef.current = draftKey;
            prevDraftValueRef.current = value;
            prevSettingsRef.current = draftSettings;
            preparingSessionRef.current += 1;
            setPreparingFilesCount(0);
            setSkippedFiles([]);
            if (noticeTimerRef.current !== null) {
                window.clearTimeout(noticeTimerRef.current);
                noticeTimerRef.current = null;
            }
            setComposerNotice(null);
            return;
        }
        if (value === prevDraftValueRef.current && draftSettings === prevSettingsRef.current) {
            return;
        }
        const textChanged = value !== prevDraftValueRef.current;
        prevDraftValueRef.current = value;
        prevSettingsRef.current = draftSettings;
        if (draftKey && (textChanged || value)) {
            saver?.schedule(draftKey, value, draftSettings);
        }
    }, [draftKey, draftSettings, value]);

    useEffect(() => {
        isMountedRef.current = true;
        const saver = draftSaverRef.current;
        const flush = () => saver?.flush();
        window.addEventListener('pagehide', flush);
        return () => {
            window.removeEventListener('pagehide', flush);
            isMountedRef.current = false;
            saver?.flush();
        };
    }, []);

    // Highlight-to-Cite integration: insert markdown blockquote and focus textarea.
    useEffect(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const handleCiteEvent = (event: Event) => {
            if (disabledRef.current) {
                return;
            }
            const detail = (event as CustomEvent<AgentCiteEventDetail | undefined>).detail;
            const blockquote = formatCitationBlockquote(detail?.quote || '');
            if (!blockquote) {
                return;
            }
            const current = valueRef.current;
            const nextValue = current.trim().length > 0 ?
                `${current.replace(/\s+$/, '')}\n\n${blockquote}` :
                blockquote;
            onChangeRef.current(nextValue);
            const ta = textareaRef.current;
            if (ta) {
                ta.focus();
                if (typeof window.requestAnimationFrame === 'function') {
                    window.requestAnimationFrame(() => {
                        const activeTa = textareaRef.current;
                        if (activeTa) {
                            activeTa.setSelectionRange(nextValue.length, nextValue.length);
                        }
                    });
                }
            }
        };
        window.addEventListener(AGENT_CITE_EVENT, handleCiteEvent);
        return () => window.removeEventListener(AGENT_CITE_EVENT, handleCiteEvent);
    }, []);

    useEffect(() => {
        const ta = textareaRef.current;
        if (!ta) {
            return;
        }
        ta.style.height = 'auto';
        const nextHeight = Math.min(ta.scrollHeight, MAX_TEXTAREA_HEIGHT);
        ta.style.height = `${Math.max(40, nextHeight)}px`;
    }, [value, pendingRequestDrawer]);

    useEffect(() => {
        if (settingsLocked || disabled) {
            setSettingsOpen(false);
            setOpenMenuId(null);
        }
    }, [settingsLocked, disabled]);

    const closeOptions = () => {
        setSettingsOpen(false);
        setOpenMenuId(null);
    };

    const runtimeModeLabel = useCallback((mode: AgentRuntimeMode): string => {
        switch (mode) {
        case 'approval-required':
            return formatMessage({id: 'agent_harness.runtime_mode.ask_first', defaultMessage: 'Ask first'});
        case 'full-access':
        case 'auto':
        case 'auto-accept-edits':
            return formatMessage({id: 'agent_harness.runtime_mode.autonomous', defaultMessage: 'Autonomous'});
        default:
            return mode;
        }
    }, [formatMessage]);

    const fileError = attachments.some((file) => file.error || (!file.uploading && !file.fileId));
    const hasUploadingAttachment = attachments.some((file) => file.uploading);
    const waitingForReply = Boolean(pendingRequestDrawer);
    const filesForNextMessage = isRunning && attachments.length > 0;
    const isPreparingAttachments = preparingFilesCount > 0;
    const filesReady = !isPreparingAttachments && skippedFiles.length === 0 && !hasUploadingAttachment && !fileError;
    const hasUploadedAttachments = attachments.some((a) => Boolean(a.fileId) && !a.error);
    const trimmedValue = value.trim();
    const canSendIdle = !disabled && !sendBlocked && !isSubmitting && filesReady && (
        trimmedValue.length > 0 || (allowEmptyWithAttachments && hasUploadedAttachments)
    );
    const canQueueNow = isRunning && !waitingForReply && Boolean(onQueue) && !isSteering && canSendIdle;
    const canSteerNow = isRunning && !waitingForReply && !filesForNextMessage && filesReady && supportsSteer && Boolean(onSteer) && !disabled && !sendBlocked && !isSubmitting && !isSteering && trimmedValue.length > 0;

    const getDisabledActionReason = (mode: 'send' | 'queue' | 'steer'): string | undefined => {
        if ((mode === 'send' && canSendIdle) || (mode === 'queue' && canQueueNow) || (mode === 'steer' && canSteerNow)) {
            return undefined;
        }
        if (sendBlocked || disabled) {
            return sendBlockedReason || formatMessage({
                id: 'agent_harness.composer.send_blocked',
                defaultMessage: 'Cannot send right now',
            });
        }
        if (isSubmitting || (mode !== 'send' && isSteering)) {
            return formatMessage({
                id: 'agent_harness.composer.sending',
                defaultMessage: 'Sending…',
            });
        }
        if (mode === 'steer' && filesForNextMessage) {
            return formatMessage({
                id: 'agent_harness.composer.steer_no_files',
                defaultMessage: 'Attachments can only be sent with Queue',
            });
        }
        if (isPreparingAttachments || hasUploadingAttachment) {
            return formatMessage({
                id: 'agent_harness.composer.waiting_for_uploads',
                defaultMessage: 'Wait for attachments to finish uploading',
            });
        }
        if (fileError) {
            return formatMessage({
                id: 'agent_harness.composer.fix_attachment_error',
                defaultMessage: 'Remove the failed attachment before sending',
            });
        }
        if (skippedFiles.length > 0) {
            return formatMessage({
                id: 'agent_harness.composer.resolve_skipped_files',
                defaultMessage: 'Dismiss the attachment notice before sending',
            });
        }
        return formatMessage({
            id: 'agent_harness.composer.type_to_send',
            defaultMessage: 'Type a message to send',
        });
    };

    const sendDisabledReason = getDisabledActionReason('send');
    const queueDisabledReason = getDisabledActionReason('queue');
    const steerDisabledReason = getDisabledActionReason('steer');

    const sendLabel = formatMessage({
        id: 'agent_harness.composer.send',
        defaultMessage: 'Send message',
    });
    const sendEnabledTooltip = sendOnCtrlEnter ?
        formatMessage({id: 'agent_harness.composer.send_ctrl_enter', defaultMessage: 'Send (Cmd/Ctrl+Enter)'}) :
        formatMessage({id: 'agent_harness.composer.send_enter', defaultMessage: 'Send (Enter)'});

    const queueLabel = formatMessage({
        id: 'agent_harness.composer.queue',
        defaultMessage: 'Queue',
        description: 'Button: send this message after the task the agent is working on now',
    });
    const queueEnabledTooltip = sendOnCtrlEnter ? formatMessage({
        id: 'agent_harness.composer.queue_tooltip_no_key',
        defaultMessage: 'Send after the current task',
        description: 'Tooltip of the Queue button when Enter inserts a new line',
    }) : formatMessage({
        id: 'agent_harness.composer.queue_tooltip',
        defaultMessage: 'Send after the current task (Enter)',
        description: 'Tooltip of the Queue button: send this message after the task the agent is working on now',
    });

    const steerLabel = formatMessage({
        id: 'agent_harness.composer.steer',
        defaultMessage: 'Guide',
    });
    const steerEnabledTooltip = formatMessage({
        id: 'agent_harness.composer.steer_tooltip',
        defaultMessage: 'Send follow-up instruction to current run (Cmd/Ctrl+Enter)',
    });

    // Parent owns clearing the durable draft only after onSubmit succeeds so failed sends keep the draft intact.
    const triggerSubmit = useCallback(() => {
        onSubmit();
    }, [onSubmit]);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Shift') {
            shiftHeldRef.current = true;
        }
        if (isPasteAsTextShortcut(e.nativeEvent, isMacPlatform())) {
            bypassNextPasteAtRef.current = Date.now();
        }
        if (e.nativeEvent.isComposing || e.keyCode === 229) {
            return;
        }
        if (e.key !== 'Enter') {
            return;
        }
        if (isRunning) {
            const withModifier = e.metaKey || e.ctrlKey;
            if (withModifier && canSteerNow) {
                e.preventDefault();
                onSteer?.();
            } else if (withModifier || (!sendOnCtrlEnter && !e.shiftKey && !e.altKey)) {
                e.preventDefault();
                if (canQueueNow) {
                    onQueue?.();
                }
            }
            return;
        }
        if (sendOnCtrlEnter) {
            if ((e.metaKey || e.ctrlKey) && canSendIdle) {
                e.preventDefault();
                triggerSubmit();
            }
            return;
        }
        if (!e.shiftKey && !e.altKey) {
            e.preventDefault();
            if (canSendIdle) {
                triggerSubmit();
            }
        }
    };

    const handleKeyUp = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Shift') {
            shiftHeldRef.current = false;
        }
    };

    const handleProviderSelect = useCallback((val: string) => {
        const matched = eligibleProviders.find((p) => p.id === val);
        if (!matched) {
            return;
        }
        if (activeProvider && matched.id === activeProvider.id) {
            return;
        }
        onProviderChange({driverKind: matched.driver_kind, providerInstanceId: matched.id});
    }, [eligibleProviders, activeProvider, onProviderChange]);

    const handleRuntimeSelect = useCallback((val: string) => {
        const nextMode = val as AgentRuntimeMode;

        // Choosing the already displayed autonomous option must not upgrade a
        // provider's narrower 'auto' or 'auto-accept-edits' policy to full access.
        if (nextMode) {
            onRuntimeModeChange(nextMode === selectedCoworkRuntimeMode ? effectiveRuntimeMode : nextMode);
        }
    }, [onRuntimeModeChange, selectedCoworkRuntimeMode, effectiveRuntimeMode]);

    const processAndAddFiles = useCallback(async (files: File[], customInfoNotice?: string) => {
        if (!onAddFilesRef.current || files.length === 0) {
            return;
        }
        const originDraftKey = draftKeyRef.current;
        const originSession = preparingSessionRef.current;
        setPreparingFilesCount((count) => count + files.length);
        try {
            const prepared = await prepareFilesForAttachment(files);
            if (
                !isMountedRef.current ||
                draftKeyRef.current !== originDraftKey ||
                preparingSessionRef.current !== originSession
            ) {
                return;
            }
            if (prepared.files.length > 0) {
                onAddFilesRef.current?.(prepared.files);
            }
            if (prepared.warnings.length > 0) {
                setSkippedFiles((previous) => [...previous, ...prepared.warnings]);
            } else if (customInfoNotice) {
                showNotice(customInfoNotice);
            } else if (prepared.compressedCount > 0) {
                showNotice(
                    formatMessage(
                        {
                            id: 'agent_harness.composer.image_compressed',
                            defaultMessage: '{count, plural, one {Compressed oversized image for upload.} other {Compressed {count} oversized images for upload.}}',
                        },
                        {count: prepared.compressedCount},
                    ),
                );
            }
        } finally {
            if (
                isMountedRef.current &&
                draftKeyRef.current === originDraftKey &&
                preparingSessionRef.current === originSession
            ) {
                setPreparingFilesCount((count) => Math.max(0, count - files.length));
            }
        }
    }, [showNotice, formatMessage]);

    const handleAttachClick = () => {
        fileInputRef.current?.click();
    };

    const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files ? Array.from(e.target.files) : [];
        if (files.length > 0 && onAddFiles) {
            processAndAddFiles(files);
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
            processAndAddFiles(files);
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
        const now = Date.now();
        const bypassShortcut = bypassNextPasteAtRef.current > 0 && (now - bypassNextPasteAtRef.current) < 1000;
        bypassNextPasteAtRef.current = 0;
        const bypassAutoAttachment = bypassShortcut || shiftHeldRef.current;

        if (!onAddFiles || disabled) {
            return;
        }
        const items = e.clipboardData?.files ? Array.from(e.clipboardData.files) : [];
        if (items.length > 0) {
            e.preventDefault();
            processAndAddFiles(items);
            return;
        }
        const pastedText = e.clipboardData?.getData('text/plain') || '';
        const disposition = pastedTextDisposition({
            text: pastedText,
            canAttach: Boolean(onAddFiles) && !disabled,
            bypassAutoAttachment,
        });
        if (disposition === 'attachment') {
            e.preventDefault();
            const file = createPastedTextFile(pastedText, attachments.map((a) => a.name));
            const shortcutHint = isMacPlatform() ? 'Shift+Cmd+V' : 'Shift+Ctrl+V';
            processAndAddFiles(
                [file],
                formatMessage(
                    {
                        id: 'agent_harness.composer.pasted_text_attached',
                        defaultMessage: 'Large text attached as {fileName} ({shortcut} to paste inline).',
                    },
                    {fileName: file.name, shortcut: shortcutHint},
                ),
            );
        }
    };

    let defaultPlaceholder = formatMessage({
        id: 'agent_harness.composer.placeholder',
        defaultMessage: 'Message {provider}…',
    }, {provider: providerDisplayName});
    if (isRunning) {
        defaultPlaceholder = formatMessage({
            id: 'agent_harness.composer.working_placeholder',
            defaultMessage: '{provider} is working... Draft your next message',
        }, {provider: providerDisplayName});
    }

    const providerSelectValue = activeProvider ? activeProvider.id : '';
    const defaultModelLabel = formatMessage({
        id: 'agent_harness.composer.default_model',
        defaultMessage: 'Default model',
    });
    const autoEffortLabel = formatMessage({
        id: 'agent_harness.effort.auto',
        defaultMessage: 'Auto effort',
    });
    const hasProviderSelection = Boolean(activeProvider) || eligibleProviders.length > 0;
    const providerTriggerLabel = activeProvider ?
        providerDisplayName :
        formatMessage({
            id: 'agent_harness.composer.no_provider',
            defaultMessage: 'Choose an agent',
        });

    const providerModels = useMemo(() => getDeduplicatedProviderModels(activeProvider), [activeProvider]);
    const resolvedModel = useMemo(
        () => resolveConcreteModel(activeProvider, model),
        [activeProvider, model],
    );

    const availableEfforts = useMemo<AgentReasoningEffort[]>(
        () => getSupportedReasoningEfforts(effectiveDriverKind, activeProvider, resolvedModel.id),
        [effectiveDriverKind, activeProvider, resolvedModel.id],
    );

    const concreteDefaultEffort = useMemo<AgentReasoningEffort>(
        () => resolveConcreteDefaultEffort(effectiveDriverKind, activeProvider, resolvedModel.id),
        [effectiveDriverKind, activeProvider, resolvedModel.id],
    );

    const effortLabel = useCallback((effort: AgentReasoningEffort): string => {
        switch (effort) {
        case '':
            return autoEffortLabel;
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
    }, [formatMessage, autoEffortLabel]);

    const effectiveEffortValue: AgentReasoningEffort = (reasoningEffort && availableEfforts.includes(reasoningEffort)) ?
        reasoningEffort :
        '';

    const committedEffortValue: AgentReasoningEffort = effectiveEffortValue || concreteDefaultEffort;

    const selectedEffortDisplay = useMemo(() => {
        if (committedEffortValue) {
            return effortLabel(committedEffortValue);
        }
        return autoEffortLabel;
    }, [committedEffortValue, effortLabel, autoEffortLabel]);

    const selectedModelDisplay = resolvedModel.isEmptyCatalogFallback ?
        defaultModelLabel :
        resolvedModel.displayName;

    const providerOptions = useMemo<ComposerSelectOption[]>(() => eligibleProviders.map((prov) => ({
        value: prov.id,
        label: prov.display_name || getAgentDriverDisplayName(prov.driver_kind),
        icon: (
            <AgentProviderIcon
                driverKind={prov.driver_kind}
                size={14}
                className='AgentComposer__providerIcon'
            />
        ),
    })), [eligibleProviders]);

    const modelOptions = useMemo<ComposerSelectOption[]>(() => {
        const opts: ComposerSelectOption[] = providerModels.map((m) => ({
            value: m.id,
            label: m.display_name || m.id,
        }));
        if (resolvedModel.isLegacy && resolvedModel.id) {
            opts.unshift({
                value: resolvedModel.id,
                label: resolvedModel.displayName,
            });
        }
        return opts;
    }, [providerModels, resolvedModel]);

    const effortOptions = useMemo<ComposerSelectOption[]>(() => {
        const opts: ComposerSelectOption[] = availableEfforts.map((eff) => ({
            value: eff,
            label: effortLabel(eff),
        }));
        if (!concreteDefaultEffort) {
            opts.unshift({
                value: '',
                label: autoEffortLabel,
            });
        }
        return opts;
    }, [availableEfforts, concreteDefaultEffort, effortLabel, autoEffortLabel]);

    const runtimeModeOptions = useMemo<ComposerSelectOption[]>(() => coworkRuntimeModes.options.map((mode) => ({
        value: mode,
        label: runtimeModeLabel(mode),
        description: mode === 'approval-required' ? formatMessage({
            id: 'agent_harness.composer.access_prompted',
            defaultMessage: 'The agent pauses to request permission. Which actions require it depends on the service.',
            description: 'How actions requiring approval work in the agent composer',
        }) : formatMessage({
            id: 'agent_harness.composer.access_autonomous',
            defaultMessage: 'The agent may use connected services and change data without your confirmation.',
            description: 'Potential impact of allowing autonomous actions in the current conversation',
        }),
        icon: (
            <RuntimeModeIcon
                mode={mode}
                size={14}
            />
        ),
    })), [coworkRuntimeModes.options, runtimeModeLabel, formatMessage]);

    const canSwitchProvider = providerOptions.length > 1 || (providerOptions.length === 1 && providerOptions[0].value !== activeProvider?.id);
    const optionsTitle = formatMessage({
        id: 'agent_harness.composer.chat_options',
        defaultMessage: 'Chat options',
        description: 'Per-conversation model and effort settings, separate from account settings',
    });
    const settingsControls = (
        <>
            {canSwitchProvider ? (
                <ComposerProviderMenu
                    fieldLabel={formatMessage({
                        id: 'agent_harness.composer.agent_label',
                        defaultMessage: 'Agent',
                        description: 'Choose the agent account for a chat',
                    })}
                    value={providerSelectValue}
                    displayLabel={providerTriggerLabel}
                    options={providerOptions}
                    onChange={handleProviderSelect}
                    onManageProviders={onManageProviders}
                    leadingIcon={hasProviderSelection ? (
                        <AgentProviderIcon
                            driverKind={effectiveDriverKind}
                            size={15}
                            className='AgentComposer__providerIcon'
                        />
                    ) : (
                        <SettingsOutlineIcon
                            size={14}
                            className='AgentComposer__providerIcon'
                        />
                    )}
                    disabled={disabled || settingsLocked}
                    busy={settingsBusy}
                    open={openMenuId === 'provider'}
                    onOpenChange={(next) => setOpenMenuId(next ? 'provider' : null)}
                    testId={`${testIdPrefix}-provider`}
                />
            ) : activeProvider && (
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
            )}

            {activeProvider && (
                <>
                    <ComposerSelect
                        fieldLabel={formatMessage({
                            id: 'agent_harness.composer.runtime_mode_label',
                            defaultMessage: 'Access mode',
                        })}
                        value={selectedCoworkRuntimeMode}
                        displayLabel={runtimeModeLabel(effectiveRuntimeMode)}
                        options={runtimeModeOptions}
                        onChange={handleRuntimeSelect}
                        leadingIcon={
                            <RuntimeModeIcon
                                mode={selectedCoworkRuntimeMode}
                                size={14}
                            />
                        }
                        disabled={disabled || settingsLocked}
                        busy={settingsBusy}
                        open={openMenuId === 'runtime'}
                        onOpenChange={(next) => setOpenMenuId(next ? 'runtime' : null)}
                        testId={`${testIdPrefix}-runtime-mode`}
                    />
                    <button
                        className='AgentComposer__iconBtn'
                        type='button'
                        aria-label={optionsTitle}
                        aria-haspopup='dialog'
                        aria-expanded={settingsOpen}
                        title={optionsTitle}
                        disabled={disabled || settingsLocked}
                        onClick={() => setSettingsOpen(true)}
                        data-testid={`${testIdPrefix}-settings-trigger`}
                    >
                        <TuneIcon size={17}/>
                    </button>
                </>
            )}
        </>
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

            {settingsOpen && !settingsLocked && (
                <GenericModal
                    className='AgentComposerOptions'
                    compassDesign={true}
                    modalHeaderText={optionsTitle}
                    onHide={closeOptions}
                    keyboardEscape={!openMenuId}
                    autoCloseOnConfirmButton={false}
                    handleConfirm={closeOptions}
                    confirmButtonText={formatMessage({
                        id: 'agent_harness.composer.done',
                        defaultMessage: 'Done',
                        description: 'Close the settings for one agent conversation',
                    })}
                >
                    <p className='AgentComposer__optionHelp'>
                        <FormattedMessage
                            id='agent_harness.composer.options_help'
                            defaultMessage='These settings apply to this chat. You can leave the defaults for everyday tasks.'
                            description='Clarifies that account settings are separate from per-chat model settings'
                        />
                    </p>
                    <div className='AgentComposer__controlsGroup AgentComposer__controlsGroup--stacked'>
                        <span className='AgentComposer__optionTitle'>
                            <FormattedMessage
                                id='agent_harness.composer.model_label'
                                defaultMessage='AI model'
                            />
                        </span>
                        {resolvedModel.isEmptyCatalogFallback ? (
                            <span
                                className='AgentComposer__control AgentComposer__control--static'
                                data-testid={`${testIdPrefix}-model-static`}
                            >
                                <span className='AgentComposer__controlLabel'>{defaultModelLabel}</span>
                            </span>
                        ) : (
                            <ComposerSelect
                                fieldLabel={formatMessage({
                                    id: 'agent_harness.composer.model_label',
                                    defaultMessage: 'AI model',
                                })}
                                value={resolvedModel.id}
                                displayLabel={selectedModelDisplay}
                                options={modelOptions}
                                onChange={onModelChange}
                                disabled={disabled || settingsLocked}
                                busy={settingsBusy}
                                stacked={true}
                                open={openMenuId === 'model'}
                                onOpenChange={(next) => setOpenMenuId(next ? 'model' : null)}
                                testId={`${testIdPrefix}-model`}
                            />
                        )}

                        {availableEfforts.length > 0 && onReasoningEffortChange && (
                            <>
                                <span className='AgentComposer__optionTitle'>
                                    <FormattedMessage
                                        id='agent_harness.composer.effort_label'
                                        defaultMessage='Reasoning effort'
                                    />
                                </span>
                                <ComposerSelect
                                    fieldLabel={formatMessage({
                                        id: 'agent_harness.composer.effort_label',
                                        defaultMessage: 'Reasoning effort',
                                    })}
                                    value={committedEffortValue}
                                    displayLabel={selectedEffortDisplay}
                                    options={effortOptions}
                                    onChange={(val) => onReasoningEffortChange(val as AgentReasoningEffort)}
                                    disabled={disabled || settingsLocked}
                                    busy={settingsBusy}
                                    stacked={true}
                                    open={openMenuId === 'effort'}
                                    onOpenChange={(next) => setOpenMenuId(next ? 'effort' : null)}
                                    testId={`${testIdPrefix}-effort`}
                                />
                            </>
                        )}
                    </div>
                    {onManageProviders && (
                        <div className='AgentComposer__popoverFooter'>
                            <button
                                type='button'
                                className='AgentComposer__popoverManageBtn'
                                onClick={() => {
                                    closeOptions();
                                    onManageProviders();
                                }}
                                data-testid={`${testIdPrefix}-popover-manage-providers`}
                            >
                                <SettingsOutlineIcon size={15}/>
                                <FormattedMessage
                                    id='agent_harness.composer.accounts'
                                    defaultMessage='Manage agents'
                                    description='Open personal agent account settings'
                                />
                            </button>
                        </div>
                    )}
                </GenericModal>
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
                    'AgentComposer__card--withDrawer': Boolean(pendingRequestDrawer),
                })}
                onDrop={handleDrop}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
            >
                {!waitingForReply && attachments.length > 0 && (
                    <div
                        className='AgentComposer__files'
                        data-testid={`${testIdPrefix}-attachments`}
                    >
                        <AttachmentChips
                            files={attachments}
                            onRemove={onRemoveAttachment}
                        />
                    </div>
                )}

                {!waitingForReply && (
                    <div className='AgentComposer__inputWrap'>
                        <textarea
                            ref={textareaRef}
                            className='AgentComposer__textarea'
                            rows={1}
                            autoFocus={autoFocus}
                            value={value}
                            onChange={(e) => onChange(e.target.value)}
                            onKeyDown={handleKeyDown}
                            onKeyUp={handleKeyUp}
                            onPaste={handlePaste}
                            onFocus={() => setIsFocused(true)}
                            onBlur={() => {
                                shiftHeldRef.current = false;
                                setIsFocused(false);
                            }}
                            placeholder={placeholder || defaultPlaceholder}
                            disabled={disabled}
                            aria-label={placeholder || defaultPlaceholder}
                            data-testid={`${testIdPrefix}-input`}
                        />
                    </div>
                )}

                {onAddFiles && !waitingForReply && (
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
                        {onAddFiles && !waitingForReply && (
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

                        {settingsLocked ? (
                            <div
                                className='AgentComposer__lockedRow'
                                data-testid={`${testIdPrefix}-locked-summary`}
                            >
                                <span
                                    className='AgentComposer__control AgentComposer__control--locked'
                                    data-testid={`${testIdPrefix}-runtime-badge`}
                                >
                                    <RuntimeModeIcon
                                        mode={effectiveRuntimeMode}
                                        size={15}
                                    />
                                    <span>{runtimeModeLabel(effectiveRuntimeMode)}</span>
                                </span>
                            </div>
                        ) : settingsControls}
                    </div>

                    <div className='AgentComposer__right'>
                        {isRunning ? (
                            <>
                                {!waitingForReply && supportsSteer && onSteer && (
                                    <ComposerActionTooltip
                                        tooltip={steerDisabledReason || steerEnabledTooltip}
                                        disabled={!canSteerNow}
                                        testId={`${testIdPrefix}-steer-btn-tooltip-wrap`}
                                    >
                                        <button
                                            type='button'
                                            className='AgentComposer__steerBtn'
                                            disabled={!canSteerNow}
                                            onClick={onSteer}
                                            aria-label={steerDisabledReason ? `${steerLabel}: ${steerDisabledReason}` : steerLabel}
                                            data-testid={`${testIdPrefix}-steer-btn`}
                                        >
                                            <SendIcon size={13}/>
                                            <span className='AgentComposer__steerText'>
                                                <FormattedMessage
                                                    id='agent_harness.composer.steer'
                                                    defaultMessage='Guide'
                                                />
                                            </span>
                                        </button>
                                    </ComposerActionTooltip>
                                )}
                                {!waitingForReply && onQueue && (
                                    <ComposerActionTooltip
                                        tooltip={queueDisabledReason || queueEnabledTooltip}
                                        disabled={!canQueueNow}
                                        testId={`${testIdPrefix}-queue-btn-tooltip-wrap`}
                                    >
                                        <Button
                                            type='button'
                                            className='AgentComposer__queueBtn'
                                            size='small'
                                            disabled={!canQueueNow}
                                            onClick={onQueue}
                                            aria-label={queueDisabledReason ? `${queueLabel}: ${queueDisabledReason}` : undefined}
                                            data-testid={`${testIdPrefix}-queue-btn`}
                                        >
                                            <FormattedMessage
                                                id='agent_harness.composer.queue'
                                                defaultMessage='Queue'
                                                description='Button: send this message after the task the agent is working on now'
                                            />
                                        </Button>
                                    </ComposerActionTooltip>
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
                                        <span className='AgentComposer__stopText'>
                                            {isStopping ? formatMessage({id: 'agent_harness.composer.stopping', defaultMessage: 'Stopping...'}) : formatMessage({
                                                id: 'agent_harness.composer.stop_task',
                                                defaultMessage: 'Stop task',
                                                description: 'Stop just the current task, preserving the conversation and any drafts',
                                            })}
                                        </span>
                                    </button>
                                )}
                            </>
                        ) : (
                            <ComposerActionTooltip
                                tooltip={sendDisabledReason || sendEnabledTooltip}
                                disabled={!canSendIdle}
                                testId={`${testIdPrefix}-send-btn-tooltip-wrap`}
                            >
                                <button
                                    type='button'
                                    className='AgentComposer__sendBtn'
                                    disabled={!canSendIdle}
                                    onClick={triggerSubmit}
                                    aria-label={sendDisabledReason ? `${sendLabel}: ${sendDisabledReason}` : sendLabel}
                                    data-testid={`${testIdPrefix}-send-btn`}
                                >
                                    <ArrowUpIcon size={17}/>
                                </button>
                            </ComposerActionTooltip>
                        )}
                    </div>
                </div>
            </div>

            {!waitingForReply && fileError && (
                <div
                    className='AgentComposer__feedback AgentComposer__feedback--error'
                    role='alert'
                >
                    <FormattedMessage
                        id='agent_harness.composer.reattach'
                        defaultMessage='Remove the failed attachment and try adding it again before sending.'
                        description='A partially uploaded set of attachments must not be sent silently'
                    />
                </div>
            )}
            {!waitingForReply && filesForNextMessage && !fileError && (
                <div
                    className='AgentComposer__feedback'
                    role='status'
                >
                    <FormattedMessage
                        id='agent_harness.composer.next_files'
                        defaultMessage='Files go with your next message. Choose Queue to send it after the current task.'
                        description='Attachments cannot be sent as a mid-task instruction'
                    />
                </div>
            )}
            {!waitingForReply && skippedFiles.length > 0 && (
                <div
                    className='AgentComposer__notice AgentComposer__notice--warning'
                    role='alert'
                    data-testid={`${testIdPrefix}-notice`}
                >
                    <div className='AgentComposer__skippedFiles'>
                        {skippedFiles.map(({name, reason}, index) => (
                            <div key={index}>
                                {reason === 'unsupported-heic' && (
                                    <FormattedMessage
                                        id='agent_harness.composer.skipped_heic'
                                        defaultMessage='Could not attach {name}. Save the HEIC/HEIF image as JPG or PNG and add it again.'
                                        values={{name}}
                                    />
                                )}
                                {reason === 'too-large' && (
                                    <FormattedMessage
                                        id='agent_harness.composer.skipped_size'
                                        defaultMessage='Could not attach {name}. Reduce the image size and add it again.'
                                        values={{name}}
                                    />
                                )}
                                {reason === 'unreadable' && (
                                    <FormattedMessage
                                        id='agent_harness.composer.skipped_image'
                                        defaultMessage='Could not read {name}. Try another copy of the image.'
                                        values={{name}}
                                    />
                                )}
                            </div>
                        ))}
                    </div>
                    <button
                        type='button'
                        className='AgentComposer__continue'
                        onClick={() => setSkippedFiles([])}
                    >
                        <FormattedMessage
                            id='agent_harness.composer.continue_without'
                            defaultMessage='{count, plural, one {Continue without this file} other {Continue without these files}}'
                            values={{count: skippedFiles.length}}
                        />
                    </button>
                </div>
            )}
            {composerNotice && !errorText && skippedFiles.length === 0 && (
                <div
                    className='AgentComposer__notice'
                    role='status'
                    data-testid={`${testIdPrefix}-notice`}
                >
                    <span className='AgentComposer__noticeText'>{composerNotice}</span>
                    <button
                        type='button'
                        className='AgentComposer__noticeDismiss'
                        onClick={() => setComposerNotice(null)}
                        aria-label={formatMessage({
                            id: 'agent_harness.composer.dismiss_notice',
                            defaultMessage: 'Dismiss notice',
                        })}
                    >
                        <CloseIcon size={12}/>
                    </button>
                </div>
            )}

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

            {!waitingForReply && (footnoteLeft || footnoteRight) && (
                <div className='AgentComposer__footnote'>
                    <span>{footnoteLeft}</span>
                    <span>{footnoteRight}</span>
                </div>
            )}
        </div>
    );
};

export default AgentComposer;
