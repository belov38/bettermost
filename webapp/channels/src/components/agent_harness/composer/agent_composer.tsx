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
    SettingsOutlineIcon,
    TuneIcon,
} from '@mattermost/compass-icons/components';
import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentProviderModel,
    AgentReasoningEffort,
    AgentRuntimeMode,
} from '@mattermost/types/agent_harness';

import {filterEligibleProviders} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';

import {
    type DebouncedDraftSaver,
    createDebouncedDraftSaver,
} from './composer_drafts';
import ComposerProviderMenu from './composer_provider_menu';
import ComposerSelect, {type ComposerSelectOption} from './composer_select';
import {prepareFilesForAttachment} from './image_compression';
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
    disabled?: boolean;
    sendBlocked?: boolean;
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
    sendBlocked = false,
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
    const [openMenuId, setOpenMenuId] = useState<'provider' | 'model' | 'effort' | 'runtime' | null>(null);
    const [composerNotice, setComposerNotice] = useState<{text: string; tone: 'info' | 'warning'} | null>(null);
    const [preparingFilesCount, setPreparingFilesCount] = useState(0);
    const openMenuIdRef = useRef(openMenuId);
    openMenuIdRef.current = openMenuId;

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

    const showNotice = useCallback((text: string, tone: 'info' | 'warning' = 'info') => {
        if (noticeTimerRef.current !== null) {
            window.clearTimeout(noticeTimerRef.current);
        }
        setComposerNotice({text, tone});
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
            preparingSessionRef.current += 1;
            setPreparingFilesCount(0);
            if (noticeTimerRef.current !== null) {
                window.clearTimeout(noticeTimerRef.current);
                noticeTimerRef.current = null;
            }
            setComposerNotice(null);
            return;
        }
        if (value === prevDraftValueRef.current) {
            return;
        }
        prevDraftValueRef.current = value;
        if (draftKey) {
            saver?.schedule(draftKey, value);
        }
    }, [draftKey, value]);

    useEffect(() => {
        isMountedRef.current = true;
        const saver = draftSaverRef.current;
        return () => {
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
        if (settingsLocked || disabled) {
            setSettingsOpen(false);
            setOpenMenuId(null);
        }
    }, [settingsLocked, disabled]);

    useEffect(() => {
        if (isNarrowPane && !settingsOpen) {
            setOpenMenuId(null);
        }
    }, [isNarrowPane, settingsOpen]);

    // Move keyboard focus into the narrow settings popover on open and handle outside Escape/click.
    useEffect(() => {
        if (!isNarrowPane || !settingsOpen || settingsLocked) {
            return undefined;
        }
        const popover = settingsPopoverRef.current;
        if (popover) {
            const firstFocusable = popover.querySelector<HTMLElement>('button.AgentComposer__selectTrigger:not(:disabled), button:not(:disabled)');
            firstFocusable?.focus();
        }
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                // First Escape closes an open inline select list; second Escape closes Settings popover.
                if (openMenuIdRef.current !== null) {
                    return;
                }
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
                setOpenMenuId(null);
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

    const hasUploadingAttachment = attachments.some((a) => a.uploading);
    const isPreparingAttachments = preparingFilesCount > 0;
    const hasUploadedAttachments = attachments.some((a) => Boolean(a.fileId) && !a.error);
    const trimmedValue = value.trim();
    const canSendIdle = !disabled && !sendBlocked && !isSubmitting && !hasUploadingAttachment && !isPreparingAttachments && (
        trimmedValue.length > 0 || (allowEmptyWithAttachments && hasUploadedAttachments)
    );
    const canSteerNow = isRunning && supportsSteer && Boolean(onSteer) && !disabled && !isSteering && trimmedValue.length > 0;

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
            if ((e.metaKey || e.ctrlKey) && canSteerNow && onSteer) {
                e.preventDefault();
                onSteer();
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
        if (nextMode) {
            onRuntimeModeChange(nextMode);
        }
    }, [onRuntimeModeChange]);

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
                showNotice(prepared.warnings[0], 'warning');
            } else if (customInfoNotice) {
                showNotice(customInfoNotice, 'info');
            } else if (prepared.compressedCount > 0) {
                showNotice(
                    formatMessage(
                        {
                            id: 'agent_harness.composer.image_compressed',
                            defaultMessage: '{count, plural, one {Compressed oversized image for upload.} other {Compressed {count} oversized images for upload.}}',
                        },
                        {count: prepared.compressedCount},
                    ),
                    'info',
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
    const providerTriggerLabel = hasProviderSelection ?
        providerDisplayName :
        formatMessage({
            id: 'agent_harness.composer.no_provider',
            defaultMessage: 'No provider',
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
        icon: (
            <RuntimeModeIcon
                mode={mode}
                size={14}
            />
        ),
    })), [coworkRuntimeModes.options, runtimeModeLabel]);

    const renderSettingsControls = (stacked: boolean) => (
        <div
            className={classNames('AgentComposer__controlsGroup', {
                'AgentComposer__controlsGroup--stacked': stacked,
            })}
        >
            {providerOptions.length > 0 || onManageProviders ? (
                <ComposerProviderMenu
                    fieldLabel={formatMessage({
                        id: 'agent_harness.composer.provider_label',
                        defaultMessage: 'AI provider',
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
                    stacked={stacked}
                    open={openMenuId === 'provider'}
                    onOpenChange={(next) => setOpenMenuId(next ? 'provider' : null)}
                    testId={`${testIdPrefix}-provider`}
                />
            ) : (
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
                    stacked={stacked}
                    open={openMenuId === 'model'}
                    onOpenChange={(next) => setOpenMenuId(next ? 'model' : null)}
                    testId={`${testIdPrefix}-model`}
                />
            )}

            {availableEfforts.length > 0 && onReasoningEffortChange && (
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
                    stacked={stacked}
                    open={openMenuId === 'effort'}
                    onOpenChange={(next) => setOpenMenuId(next ? 'effort' : null)}
                    testId={`${testIdPrefix}-effort`}
                />
            )}

            {!stacked && (
                <span
                    className='AgentComposer__divider'
                    aria-hidden='true'
                />
            )}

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
                stacked={stacked}
                open={openMenuId === 'runtime'}
                onOpenChange={(next) => setOpenMenuId(next ? 'runtime' : null)}
                testId={`${testIdPrefix}-runtime-mode`}
            />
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
                    {onManageProviders && (
                        <div className='AgentComposer__popoverFooter'>
                            <button
                                type='button'
                                className='AgentComposer__popoverManageBtn'
                                onClick={() => {
                                    setOpenMenuId(null);
                                    setSettingsOpen(false);
                                    settingsBtnRef.current?.focus();
                                    onManageProviders();
                                }}
                                data-testid={`${testIdPrefix}-popover-manage-providers`}
                            >
                                <SettingsOutlineIcon size={14}/>
                                <FormattedMessage
                                    id='agent_harness.composer.manage_providers'
                                    defaultMessage='Manage providers…'
                                />
                            </button>
                        </div>
                    )}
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
                                            {availableEfforts.length > 0 && committedEffortValue && (
                                                <>
                                                    <span className='AgentComposer__dotSep'>{'·'}</span>
                                                    <span>{selectedEffortDisplay}</span>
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
                                onClick={triggerSubmit}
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

            {composerNotice && !errorText && (
                <div
                    className={classNames('AgentComposer__notice', {
                        'AgentComposer__notice--warning': composerNotice.tone === 'warning',
                    })}
                    role={composerNotice.tone === 'warning' ? 'alert' : 'status'}
                    data-testid={`${testIdPrefix}-notice`}
                >
                    <span className='AgentComposer__noticeText'>{composerNotice.text}</span>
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
