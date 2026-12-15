// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';
import {Link} from 'react-router-dom';

import {
    AlertCircleOutlineIcon,
    ArrowLeftIcon,
    CalendarOutlineIcon,
    ClockOutlineIcon,
    OpenInNewIcon,
    PauseIcon,
    PencilOutlineIcon,
    PlayOutlineIcon,
    PlusIcon,
    RefreshIcon,
    TrashCanOutlineIcon,
} from '@mattermost/compass-icons/components';
import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentRuntimeMode,
    AgentSchedule,
} from '@mattermost/types/agent_harness';
import type {Channel} from '@mattermost/types/channels';

import {Preferences} from 'mattermost-redux/constants';
import {getAllChannels, getMyChannels} from 'mattermost-redux/selectors/entities/channels';
import {getBool} from 'mattermost-redux/selectors/entities/preferences';
import {getCurrentTeam} from 'mattermost-redux/selectors/entities/teams';
import {getCurrentTimezone} from 'mattermost-redux/selectors/entities/timezone';

import {
    createAgentScheduleAction,
    deleteAgentScheduleAction,
    fetchAgentSchedules,
    getAgentRunRoute,
    runAgentScheduleNowAction,
    updateAgentScheduleAction,
} from 'actions/agent_harness';
import {
    areAgentSchedulesLoaded,
    areAgentSchedulesLoading,
    getAgentProviders,
    getAgentSchedules,
    getAgentSchedulesError,
} from 'selectors/views/agent_harness';

import {filterEligibleProviders} from 'components/agent_harness/provider_eligibility';
import AgentProviderIcon, {getAgentDriverDisplayName} from 'components/agent_harness/provider_icon';

import type {GlobalState} from 'types/store';

import {
    createDefaultPreset,
    formatIntervalHuman,
    formatScheduleHuman,
    formatTimeHHMM,
    INTERVAL_PRESET_OPTIONS,
    parseTimeHHMM,
    presetToScheduleTiming,
    scheduleTimingToPreset,
    validateCronExpression,
    WEEKDAY_OPTIONS,
    type SchedulePresetKind,
    type SchedulePresetValue,
    type ScheduleWeekday,
} from './schedule_presets';

import './agent_schedules_panel.scss';

export type AgentSchedulesPanelProps = {
    providers?: AgentProviderInstance[];
    onSchedulesChanged?: (schedules: AgentSchedule[]) => void;
    externalCreateNonce?: number;
    hideToolbar?: boolean;
    skipInitialFetch?: boolean;
};

type FriendlyExecutionMode = 'approval-required' | 'full-access';

type ScheduleStarterTemplate = {
    id: string;
    title: string;
    description: string;
    prompt: string;
    preset: SchedulePresetValue;
    runtimeMode: FriendlyExecutionMode;
};

type ScheduleFormState = {
    editingId: string | null;
    title: string;
    prompt: string;
    preset: SchedulePresetValue;
    driver: AgentDriverKind | '';
    providerInstanceId: string;
    model: string;
    runtimeMode: FriendlyExecutionMode;
    originalRuntimeMode?: AgentRuntimeMode;
    runtimeModeModified: boolean;
    channelId: string;
    enabled: boolean;
};

const PRESET_TABS: Array<{kind: SchedulePresetKind; label: string}> = [
    {kind: 'daily', label: 'Daily'},
    {kind: 'weekdays', label: 'Weekdays'},
    {kind: 'weekly', label: 'Weekly'},
    {kind: 'interval', label: 'Interval'},
    {kind: 'custom', label: 'Custom'},
];

const STARTER_TEMPLATES: ScheduleStarterTemplate[] = [
    {
        id: 'morning-digest',
        title: 'Morning team digest',
        description: 'Weekdays at 09:00 UTC · Summarize updates & blockers',
        prompt: 'Review recent messages and open threads, then summarize key updates, decisions, and blockers for the morning.',
        preset: {
            ...createDefaultPreset(),
            kind: 'weekdays',
            hour: 9,
            minute: 0,
        },
        runtimeMode: 'full-access',
    },
    {
        id: 'friday-wrapup',
        title: 'Weekly Friday wrap-up',
        description: 'Every Friday at 16:00 UTC · Highlights & next week priorities',
        prompt: 'Compile a concise weekly wrap-up of completed work, key highlights, and top priorities for next week.',
        preset: {
            ...createDefaultPreset(),
            kind: 'weekly',
            weekday: 5,
            hour: 16,
            minute: 0,
        },
        runtimeMode: 'full-access',
    },
    {
        id: 'daily-inbox-check',
        title: 'Daily inbox/channel check',
        description: 'Every day at 08:30 UTC · Catch unanswered items early',
        prompt: 'Check recent messages for unanswered questions, action items, and anything needing my attention today.',
        preset: {
            ...createDefaultPreset(),
            kind: 'daily',
            hour: 8,
            minute: 30,
        },
        runtimeMode: 'full-access',
    },
];

function toFriendlyMode(mode: AgentRuntimeMode | undefined): FriendlyExecutionMode {
    if (mode === 'approval-required') {
        return 'approval-required';
    }
    return 'full-access';
}

function getFriendlyModeLabel(mode: AgentRuntimeMode | undefined): string {
    return toFriendlyMode(mode) === 'full-access' ? 'Autonomous' : 'Ask first';
}

export function formatScheduleTimestamp(
    ms: number | undefined,
    options?: {locale?: string; timeZone?: string; useMilitaryTime?: boolean},
): string {
    if (!ms || ms <= 0) {
        return '—';
    }
    const locale = options?.locale || undefined;
    try {
        const fmtOptions: Intl.DateTimeFormatOptions = {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: options?.useMilitaryTime ? false : undefined,
            timeZoneName: 'shortOffset',
        };
        if (options?.timeZone) {
            fmtOptions.timeZone = options.timeZone;
        }
        return new Intl.DateTimeFormat(locale, fmtOptions).format(new Date(ms));
    } catch {
        try {
            return new Intl.DateTimeFormat(locale, {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: options?.useMilitaryTime ? false : undefined,
                timeZone: options?.timeZone,
                timeZoneName: 'short',
            }).format(new Date(ms));
        } catch {
            return String(ms);
        }
    }
}

function getScheduleStatus(schedule: AgentSchedule): {key: 'active' | 'paused' | 'error'; label: string} {
    if (!schedule.enabled) {
        return {key: 'paused', label: 'Paused'};
    }
    if (schedule.last_error) {
        return {key: 'error', label: 'Needs attention'};
    }
    return {key: 'active', label: 'Active'};
}

function createEmptyFormState(defaultProvider?: AgentProviderInstance): ScheduleFormState {
    const defaultModel = defaultProvider?.models?.find((m) => m.is_default)?.id || defaultProvider?.models?.[0]?.id || '';
    return {
        editingId: null,
        title: '',
        prompt: '',
        preset: createDefaultPreset(),
        driver: defaultProvider?.driver_kind || '',
        providerInstanceId: defaultProvider?.id || '',
        model: defaultModel,
        runtimeMode: 'full-access',
        originalRuntimeMode: undefined,
        runtimeModeModified: false,
        channelId: '',
        enabled: true,
    };
}

function createFormStateFromSchedule(schedule: AgentSchedule): ScheduleFormState {
    return {
        editingId: schedule.id,
        title: schedule.title || '',
        prompt: schedule.prompt || '',
        preset: scheduleTimingToPreset(schedule),
        driver: schedule.driver || '',
        providerInstanceId: schedule.provider_instance_id || '',
        model: schedule.model || '',
        runtimeMode: toFriendlyMode(schedule.runtime_mode),
        originalRuntimeMode: schedule.runtime_mode,
        runtimeModeModified: false,
        channelId: schedule.channel_id || '',
        enabled: schedule.enabled,
    };
}

const AgentSchedulesPanel: React.FC<AgentSchedulesPanelProps> = ({
    providers: providersProp,
    onSchedulesChanged,
    externalCreateNonce,
    hideToolbar = false,
    skipInitialFetch = false,
}) => {
    const dispatch = useDispatch();
    const {formatMessage, locale} = useIntl();
    const storeProviders = useSelector(getAgentProviders);
    const schedules = useSelector(getAgentSchedules);
    const schedulesLoaded = useSelector(areAgentSchedulesLoaded);
    const schedulesLoading = useSelector(areAgentSchedulesLoading);
    const storeLoadError = useSelector(getAgentSchedulesError);
    const myChannels = useSelector(getMyChannels);
    const allChannelsById = useSelector(getAllChannels);
    const currentTeam = useSelector(getCurrentTeam);
    const userTimezone = useSelector(getCurrentTimezone);
    const useMilitaryTime = useSelector((state: GlobalState) => getBool(state, Preferences.CATEGORY_DISPLAY_SETTINGS, Preferences.USE_MILITARY_TIME, false));

    const providers = providersProp ?? storeProviders;
    const eligibleProviders = useMemo(() => filterEligibleProviders(providers), [providers]);

    // Keep all ACP instances selectable; deduplicate single-instance drivers by driver_kind.
    const selectableProviders = useMemo(() => {
        const seen = new Set<AgentDriverKind>();
        const result: AgentProviderInstance[] = [];
        for (const prov of eligibleProviders) {
            if (prov.driver_kind === 'acp' || !seen.has(prov.driver_kind)) {
                seen.add(prov.driver_kind);
                result.push(prov);
            }
        }
        return result;
    }, [eligibleProviders]);

    const targetableChannels = useMemo(() => {
        return (myChannels || []).
            filter((ch: Channel) => ch && (ch.type === 'O' || ch.type === 'P') && ch.delete_at === 0).
            sort((a: Channel, b: Channel) => (a.display_name || a.name).localeCompare(b.display_name || b.name));
    }, [myChannels]);

    const loading = schedulesLoading && !schedulesLoaded;
    const loadError = storeLoadError;
    const [actionError, setActionError] = useState<string | null>(null);
    const [statusNotice, setStatusNotice] = useState<string | null>(null);

    const [formState, setFormState] = useState<ScheduleFormState | null>(null);
    const [saving, setSaving] = useState(false);
    const [busyScheduleId, setBusyScheduleId] = useState<string | null>(null);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

    const loadSchedules = useCallback(async (force = false) => {
        const res = await dispatch(fetchAgentSchedules({force}));
        if (res?.data) {
            onSchedulesChanged?.(res.data);
        }
    }, [dispatch, onSchedulesChanged]);

    useEffect(() => {
        if (skipInitialFetch) {
            return;
        }
        loadSchedules(false);
    }, [loadSchedules, skipInitialFetch]);

    useEffect(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const handleFocus = () => {
            dispatch(fetchAgentSchedules());
        };
        window.addEventListener('focus', handleFocus);
        return () => window.removeEventListener('focus', handleFocus);
    }, [dispatch]);

    const formatTimestamp = useCallback((ms: number | undefined): string => {
        return formatScheduleTimestamp(ms, {
            locale,
            timeZone: userTimezone || undefined,
            useMilitaryTime,
        });
    }, [locale, useMilitaryTime, userTimezone]);

    const selectedProvider = useMemo(() => {
        if (!formState?.driver) {
            return undefined;
        }
        if (formState.providerInstanceId) {
            const byId = selectableProviders.find((p) => p.id === formState.providerInstanceId) ??
                providers.find((p) => p.id === formState.providerInstanceId);
            if (byId) {
                return byId;
            }
        }
        return selectableProviders.find((p) => p.driver_kind === formState.driver) ??
            providers.find((p) => p.driver_kind === formState.driver);
    }, [formState?.driver, formState?.providerInstanceId, providers, selectableProviders]);

    const availableModels = useMemo(() => {
        return selectedProvider?.models ?? [];
    }, [selectedProvider]);

    const customCronValidation = useMemo(() => {
        if (!formState || formState.preset.kind !== 'custom') {
            return {valid: true};
        }
        return validateCronExpression(formState.preset.customCron);
    }, [formState]);

    const formPreviewTiming = useMemo(() => {
        if (!formState) {
            return '';
        }
        if (formState.preset.kind === 'custom' && !customCronValidation.valid) {
            return '';
        }
        return formatScheduleHuman(presetToScheduleTiming(formState.preset));
    }, [customCronValidation.valid, formState]);

    const openCreateForm = useCallback(() => {
        setActionError(null);
        setStatusNotice(null);
        setConfirmDeleteId(null);
        setFormState(createEmptyFormState(selectableProviders[0]));
    }, [selectableProviders]);

    const lastHandledCreateNonceRef = useRef(0);
    useEffect(() => {
        if (externalCreateNonce && externalCreateNonce > lastHandledCreateNonceRef.current) {
            lastHandledCreateNonceRef.current = externalCreateNonce;
            openCreateForm();
        }
    }, [externalCreateNonce, openCreateForm]);

    const openTemplateForm = useCallback((template: ScheduleStarterTemplate) => {
        setActionError(null);
        setStatusNotice(null);
        setConfirmDeleteId(null);
        const base = createEmptyFormState(selectableProviders[0]);
        setFormState({
            ...base,
            title: template.title,
            prompt: template.prompt,
            preset: {...template.preset},
            runtimeMode: template.runtimeMode,
        });
    }, [selectableProviders]);

    const openEditForm = useCallback((schedule: AgentSchedule) => {
        setActionError(null);
        setStatusNotice(null);
        setConfirmDeleteId(null);
        setFormState(createFormStateFromSchedule(schedule));
    }, []);

    const closeForm = useCallback(() => {
        setFormState(null);
        setActionError(null);
    }, []);

    const providerOptionValue = useCallback((prov: AgentProviderInstance): string => {
        return prov.driver_kind === 'acp' ? `${prov.driver_kind}:${prov.id}` : prov.driver_kind;
    }, []);

    const handleFormDriverChange = useCallback((rawSelection: string) => {
        setFormState((prev) => {
            if (!prev) {
                return prev;
            }
            if (!rawSelection) {
                return {...prev, driver: '', providerInstanceId: '', model: ''};
            }
            const prov = selectableProviders.find((p) => providerOptionValue(p) === rawSelection) ??
                selectableProviders.find((p) => p.driver_kind === rawSelection);
            const nextDriver = (prov?.driver_kind || (rawSelection.startsWith('acp:') ? 'acp' : rawSelection)) as AgentDriverKind;
            const nextProviderInstanceId = prov?.id || (rawSelection.startsWith('acp:') ? rawSelection.slice(4) : '');
            const defaultModel = prov?.models?.find((m) => m.is_default)?.id || prov?.models?.[0]?.id || '';
            return {
                ...prev,
                driver: nextDriver,
                providerInstanceId: nextProviderInstanceId,
                model: defaultModel,
            };
        });
    }, [providerOptionValue, selectableProviders]);

    const handleFormSubmit = useCallback(async (e: React.FormEvent) => {
        e.preventDefault();
        if (!formState) {
            return;
        }
        const trimmedPrompt = formState.prompt.trim();
        if (!trimmedPrompt) {
            setActionError(formatMessage({
                id: 'agent_harness.schedules.prompt_required',
                defaultMessage: 'Enter instructions for what the agent should do.',
            }));
            return;
        }
        if (formState.preset.kind === 'custom') {
            const check = validateCronExpression(formState.preset.customCron);
            if (!check.valid) {
                setActionError(check.error || formatMessage({
                    id: 'agent_harness.schedules.invalid_cron',
                    defaultMessage: 'Enter a valid 5-field cron expression.',
                }));
                return;
            }
        }

        const timing = presetToScheduleTiming(formState.preset);
        setSaving(true);
        setActionError(null);
        try {
            if (formState.editingId) {
                const effectiveRuntimeMode = formState.runtimeModeModified ?
                    formState.runtimeMode :
                    formState.originalRuntimeMode;
                const res = await dispatch(updateAgentScheduleAction(formState.editingId, {
                    title: formState.title.trim(),
                    prompt: trimmedPrompt,
                    cron_expr: timing.cron_expr,
                    interval_seconds: timing.interval_seconds,
                    driver: (formState.driver || '') as AgentDriverKind,
                    provider_instance_id: formState.driver ? formState.providerInstanceId : '',
                    model: formState.driver ? formState.model.trim() : '',
                    cwd: '',
                    runtime_mode: effectiveRuntimeMode,
                    channel_id: formState.channelId,
                    enabled: formState.enabled,
                }));
                if (res?.error || !res?.data) {
                    throw res?.error || new Error('Failed to save schedule.');
                }
                const nextList = schedules.map((item) => (item.id === res.data!.id ? res.data! : item));
                onSchedulesChanged?.(nextList);
                setStatusNotice(formatMessage({
                    id: 'agent_harness.schedules.updated_notice',
                    defaultMessage: 'Schedule updated.',
                }));
            } else {
                const res = await dispatch(createAgentScheduleAction({
                    title: formState.title.trim(),
                    prompt: trimmedPrompt,
                    cron_expr: timing.cron_expr,
                    interval_seconds: timing.interval_seconds,
                    driver: formState.driver || undefined,
                    ...(formState.driver && formState.providerInstanceId ? {provider_instance_id: formState.providerInstanceId} : {}),
                    model: formState.model.trim(),
                    cwd: '',
                    runtime_mode: formState.runtimeMode,
                    channel_id: formState.channelId,
                    enabled: true,
                }));
                if (res?.error || !res?.data) {
                    throw res?.error || new Error('Failed to save schedule.');
                }
                onSchedulesChanged?.([res.data, ...schedules]);
                setStatusNotice(formatMessage({
                    id: 'agent_harness.schedules.created_notice',
                    defaultMessage: 'Schedule created.',
                }));
            }
            setFormState(null);
        } catch (err) {
            setActionError((err as Error)?.message || formatMessage({
                id: 'agent_harness.schedules.save_error',
                defaultMessage: 'Failed to save schedule.',
            }));
        } finally {
            setSaving(false);
        }
    }, [dispatch, formState, formatMessage, onSchedulesChanged, schedules]);

    const handleToggleEnabled = useCallback(async (schedule: AgentSchedule) => {
        setBusyScheduleId(schedule.id);
        setActionError(null);
        setStatusNotice(null);
        try {
            const res = await dispatch(updateAgentScheduleAction(schedule.id, {enabled: !schedule.enabled}));
            if (res?.error || !res?.data) {
                throw res?.error || new Error('Failed to update schedule status.');
            }
            const updated = res.data;
            const nextList = schedules.map((item) => (item.id === updated.id ? updated : item));
            onSchedulesChanged?.(nextList);
            setStatusNotice(updated.enabled ?
                formatMessage({id: 'agent_harness.schedules.resumed_notice', defaultMessage: 'Schedule resumed.'}) :
                formatMessage({id: 'agent_harness.schedules.paused_notice', defaultMessage: 'Schedule paused.'}),
            );
        } catch (err) {
            setActionError((err as Error)?.message || formatMessage({
                id: 'agent_harness.schedules.toggle_error',
                defaultMessage: 'Failed to update schedule status.',
            }));
        } finally {
            setBusyScheduleId(null);
        }
    }, [dispatch, formatMessage, onSchedulesChanged, schedules]);

    const handleRunNow = useCallback(async (schedule: AgentSchedule) => {
        setBusyScheduleId(schedule.id);
        setActionError(null);
        setStatusNotice(null);
        try {
            const res = await dispatch(runAgentScheduleNowAction(schedule.id));
            if (res?.error) {
                throw res.error;
            }
            setStatusNotice(formatMessage(
                {
                    id: 'agent_harness.schedules.run_started_notice',
                    defaultMessage: 'Started "{title}".',
                },
                {title: schedule.title || 'Schedule'},
            ));
        } catch (err) {
            setActionError((err as Error)?.message || formatMessage({
                id: 'agent_harness.schedules.run_error',
                defaultMessage: 'Failed to run schedule.',
            }));
        } finally {
            setBusyScheduleId(null);
        }
    }, [dispatch, formatMessage]);

    const handleDeleteConfirmed = useCallback(async (schedule: AgentSchedule) => {
        setBusyScheduleId(schedule.id);
        setActionError(null);
        setStatusNotice(null);
        try {
            const res = await dispatch(deleteAgentScheduleAction(schedule.id));
            if (res?.error) {
                throw res.error;
            }
            const nextList = schedules.filter((item) => item.id !== schedule.id);
            onSchedulesChanged?.(nextList);
            setConfirmDeleteId(null);
            setStatusNotice(formatMessage({
                id: 'agent_harness.schedules.deleted_notice',
                defaultMessage: 'Schedule deleted.',
            }));
        } catch (err) {
            setActionError((err as Error)?.message || formatMessage({
                id: 'agent_harness.schedules.delete_error',
                defaultMessage: 'Failed to delete schedule.',
            }));
        } finally {
            setBusyScheduleId(null);
        }
    }, [dispatch, formatMessage, onSchedulesChanged, schedules]);

    const resolveTargetChannelLabel = useCallback((channelId?: string): string => {
        if (!channelId) {
            return formatMessage({
                id: 'agent_harness.schedules.target_dm',
                defaultMessage: 'Direct message',
            });
        }
        const ch = allChannelsById?.[channelId] ?? targetableChannels.find((c) => c.id === channelId);
        if (ch) {
            return `#${ch.display_name || ch.name}`;
        }
        return formatMessage({
            id: 'agent_harness.schedules.target_channel_fallback',
            defaultMessage: 'Channel',
        });
    }, [allChannelsById, formatMessage, targetableChannels]);

    const intervalOptions = useMemo(() => {
        if (!formState || formState.preset.kind !== 'interval') {
            return INTERVAL_PRESET_OPTIONS;
        }
        const currentSecs = formState.preset.intervalSeconds;
        if (INTERVAL_PRESET_OPTIONS.some((opt) => opt.seconds === currentSecs)) {
            return INTERVAL_PRESET_OPTIONS;
        }
        return [
            {seconds: currentSecs, label: formatIntervalHuman(currentSecs)},
            ...INTERVAL_PRESET_OPTIONS,
        ];
    }, [formState]);

    if (formState) {
        const isEditing = Boolean(formState.editingId);
        const canSubmit = !saving &&
            formState.prompt.trim().length > 0 &&
            (formState.preset.kind !== 'custom' || customCronValidation.valid);

        let submitLabel = formatMessage({
            id: 'agent_harness.schedules.create_btn',
            defaultMessage: 'Create schedule',
        });
        if (saving) {
            submitLabel = formatMessage({
                id: 'agent_harness.schedules.saving',
                defaultMessage: 'Saving…',
            });
        } else if (isEditing) {
            submitLabel = formatMessage({
                id: 'agent_harness.schedules.save_changes',
                defaultMessage: 'Save changes',
            });
        }

        return (
            <div
                className='AgentSchedulesPanel'
                data-testid='agent-schedules-form-view'
            >
                <div className='AgentSchedulesPanel__formHeader'>
                    <button
                        type='button'
                        className='btn btn-tertiary btn-xs AgentSchedulesPanel__backBtn'
                        onClick={closeForm}
                        disabled={saving}
                        data-testid='agent-schedule-form-back'
                    >
                        <ArrowLeftIcon size={14}/>
                        <FormattedMessage
                            id='agent_harness.schedules.back'
                            defaultMessage='Back'
                        />
                    </button>
                    <h4 className='AgentSchedulesPanel__formTitle'>
                        {isEditing ? (
                            <FormattedMessage
                                id='agent_harness.schedules.edit_title'
                                defaultMessage='Edit schedule'
                            />
                        ) : (
                            <FormattedMessage
                                id='agent_harness.schedules.create_title'
                                defaultMessage='New schedule'
                            />
                        )}
                    </h4>
                </div>

                {actionError && (
                    <div
                        className='AgentSchedulesPanel__banner AgentSchedulesPanel__banner--error'
                        role='alert'
                        data-testid='agent-schedules-error'
                    >
                        <AlertCircleOutlineIcon size={16}/>
                        <span>{actionError}</span>
                    </div>
                )}

                <form
                    className='AgentSchedulesPanel__form'
                    onSubmit={handleFormSubmit}
                    data-testid='agent-schedule-form'
                >
                    <div className='AgentSchedulesPanel__field'>
                        <label
                            htmlFor='agent-schedule-title-input'
                            className='AgentSchedulesPanel__label'
                        >
                            <FormattedMessage
                                id='agent_harness.schedules.field.title'
                                defaultMessage='Title'
                            />
                        </label>
                        <input
                            id='agent-schedule-title-input'
                            type='text'
                            className='form-control AgentSchedulesPanel__input'
                            value={formState.title}
                            maxLength={256}
                            placeholder={formatMessage({
                                id: 'agent_harness.schedules.field.title_placeholder',
                                defaultMessage: 'e.g., Morning team digest',
                            })}
                            onChange={(e) => setFormState((prev) => (prev ? {...prev, title: e.target.value} : prev))}
                            data-testid='agent-schedule-title-input'
                        />
                    </div>

                    <div className='AgentSchedulesPanel__field'>
                        <label
                            htmlFor='agent-schedule-prompt-input'
                            className='AgentSchedulesPanel__label'
                        >
                            <FormattedMessage
                                id='agent_harness.schedules.field.prompt'
                                defaultMessage='Instructions'
                            />
                        </label>
                        <textarea
                            id='agent-schedule-prompt-input'
                            className='form-control AgentSchedulesPanel__textarea'
                            rows={3}
                            required={true}
                            value={formState.prompt}
                            placeholder={formatMessage({
                                id: 'agent_harness.schedules.field.prompt_placeholder',
                                defaultMessage: 'Summarize key updates from this week and highlight blockers',
                            })}
                            onChange={(e) => setFormState((prev) => (prev ? {...prev, prompt: e.target.value} : prev))}
                            data-testid='agent-schedule-prompt-input'
                        />
                    </div>

                    <div className='AgentSchedulesPanel__field'>
                        <span className='AgentSchedulesPanel__label'>
                            <FormattedMessage
                                id='agent_harness.schedules.field.cadence'
                                defaultMessage='Schedule'
                            />
                        </span>
                        <div
                            className='AgentSchedulesPanel__presetBar'
                            role='group'
                            aria-label={formatMessage({
                                id: 'agent_harness.schedules.field.cadence_group',
                                defaultMessage: 'Schedule frequency',
                            })}
                        >
                            {PRESET_TABS.map((tab) => (
                                <button
                                    key={tab.kind}
                                    type='button'
                                    className={classNames('AgentSchedulesPanel__presetBtn', {
                                        'AgentSchedulesPanel__presetBtn--active': formState.preset.kind === tab.kind,
                                    })}
                                    aria-pressed={formState.preset.kind === tab.kind}
                                    onClick={() => setFormState((prev) => {
                                        if (!prev) {
                                            return prev;
                                        }
                                        const nextPreset: SchedulePresetValue = {
                                            ...prev.preset,
                                            kind: tab.kind,
                                        };
                                        if (tab.kind === 'custom' && prev.preset.kind !== 'custom') {
                                            const timing = presetToScheduleTiming(prev.preset);
                                            if (timing.cron_expr) {
                                                nextPreset.customCron = timing.cron_expr;
                                            }
                                        }
                                        return {...prev, preset: nextPreset};
                                    })}
                                    data-testid={`agent-schedule-preset-${tab.kind}`}
                                >
                                    {tab.label}
                                </button>
                            ))}
                        </div>

                        <div className='AgentSchedulesPanel__cadenceControls'>
                            {(formState.preset.kind === 'daily' || formState.preset.kind === 'weekdays') && (
                                <div className='AgentSchedulesPanel__inlineRow'>
                                    <label
                                        htmlFor='agent-schedule-time-input'
                                        className='AgentSchedulesPanel__subLabel'
                                    >
                                        <FormattedMessage
                                            id='agent_harness.schedules.field.time_utc'
                                            defaultMessage='Time (UTC)'
                                        />
                                    </label>
                                    <input
                                        id='agent-schedule-time-input'
                                        type='time'
                                        className='form-control AgentSchedulesPanel__timeInput'
                                        value={formatTimeHHMM(formState.preset.hour, formState.preset.minute)}
                                        onChange={(e) => {
                                            const parsed = parseTimeHHMM(e.target.value);
                                            if (!parsed) {
                                                return;
                                            }
                                            setFormState((prev) => (prev ? {
                                                ...prev,
                                                preset: {...prev.preset, hour: parsed.hour, minute: parsed.minute},
                                            } : prev));
                                        }}
                                        data-testid='agent-schedule-time-input'
                                    />
                                </div>
                            )}

                            {formState.preset.kind === 'weekly' && (
                                <div className='AgentSchedulesPanel__twoCol'>
                                    <div className='AgentSchedulesPanel__subField'>
                                        <label
                                            htmlFor='agent-schedule-weekday-select'
                                            className='AgentSchedulesPanel__subLabel'
                                        >
                                            <FormattedMessage
                                                id='agent_harness.schedules.field.day'
                                                defaultMessage='Day of week'
                                            />
                                        </label>
                                        <select
                                            id='agent-schedule-weekday-select'
                                            className='form-control AgentSchedulesPanel__select'
                                            value={String(formState.preset.weekday)}
                                            onChange={(e) => {
                                                const day = Number.parseInt(e.target.value, 10) as ScheduleWeekday;
                                                setFormState((prev) => (prev ? {
                                                    ...prev,
                                                    preset: {...prev.preset, weekday: day},
                                                } : prev));
                                            }}
                                            data-testid='agent-schedule-weekday-select'
                                        >
                                            {WEEKDAY_OPTIONS.map((opt) => (
                                                <option
                                                    key={opt.value}
                                                    value={String(opt.value)}
                                                >
                                                    {opt.label}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className='AgentSchedulesPanel__subField'>
                                        <label
                                            htmlFor='agent-schedule-time-input'
                                            className='AgentSchedulesPanel__subLabel'
                                        >
                                            <FormattedMessage
                                                id='agent_harness.schedules.field.time_utc'
                                                defaultMessage='Time (UTC)'
                                            />
                                        </label>
                                        <input
                                            id='agent-schedule-time-input'
                                            type='time'
                                            className='form-control AgentSchedulesPanel__timeInput'
                                            value={formatTimeHHMM(formState.preset.hour, formState.preset.minute)}
                                            onChange={(e) => {
                                                const parsed = parseTimeHHMM(e.target.value);
                                                if (!parsed) {
                                                    return;
                                                }
                                                setFormState((prev) => (prev ? {
                                                    ...prev,
                                                    preset: {...prev.preset, hour: parsed.hour, minute: parsed.minute},
                                                } : prev));
                                            }}
                                            data-testid='agent-schedule-time-input'
                                        />
                                    </div>
                                </div>
                            )}

                            {formState.preset.kind === 'interval' && (
                                <div className='AgentSchedulesPanel__subField'>
                                    <label
                                        htmlFor='agent-schedule-interval-select'
                                        className='AgentSchedulesPanel__subLabel'
                                    >
                                        <FormattedMessage
                                            id='agent_harness.schedules.field.repeat_every'
                                            defaultMessage='Repeat every'
                                        />
                                    </label>
                                    <select
                                        id='agent-schedule-interval-select'
                                        className='form-control AgentSchedulesPanel__select'
                                        value={String(formState.preset.intervalSeconds)}
                                        onChange={(e) => {
                                            const seconds = Number.parseInt(e.target.value, 10);
                                            setFormState((prev) => (prev ? {
                                                ...prev,
                                                preset: {...prev.preset, intervalSeconds: seconds},
                                            } : prev));
                                        }}
                                        data-testid='agent-schedule-interval-select'
                                    >
                                        {intervalOptions.map((opt) => (
                                            <option
                                                key={opt.seconds}
                                                value={String(opt.seconds)}
                                            >
                                                {opt.label}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            )}

                            {formState.preset.kind === 'custom' && (
                                <div className='AgentSchedulesPanel__subField'>
                                    <label
                                        htmlFor='agent-schedule-cron-input'
                                        className='AgentSchedulesPanel__subLabel'
                                    >
                                        <FormattedMessage
                                            id='agent_harness.schedules.field.custom_cron'
                                            defaultMessage='5-field cron expression (UTC)'
                                        />
                                    </label>
                                    <input
                                        id='agent-schedule-cron-input'
                                        type='text'
                                        className={classNames('form-control AgentSchedulesPanel__input AgentSchedulesPanel__mono', {
                                            'AgentSchedulesPanel__input--invalid': !customCronValidation.valid,
                                        })}
                                        value={formState.preset.customCron}
                                        placeholder='0 9 * * 1-5'
                                        onChange={(e) => setFormState((prev) => (prev ? {
                                            ...prev,
                                            preset: {...prev.preset, customCron: e.target.value},
                                        } : prev))}
                                        data-testid='agent-schedule-cron-input'
                                    />
                                    {!customCronValidation.valid && customCronValidation.error && (
                                        <p
                                            className='AgentSchedulesPanel__fieldError'
                                            role='alert'
                                            data-testid='agent-schedule-cron-error'
                                        >
                                            {customCronValidation.error}
                                        </p>
                                    )}
                                </div>
                            )}

                            {formPreviewTiming && (
                                <div
                                    className='AgentSchedulesPanel__preview'
                                    data-testid='agent-schedule-cadence-preview'
                                >
                                    <ClockOutlineIcon size={14}/>
                                    <span>
                                        {formPreviewTiming}
                                    </span>
                                </div>
                            )}
                        </div>
                    </div>

                    <div className='AgentSchedulesPanel__twoCol'>
                        <div className='AgentSchedulesPanel__field'>
                            <label
                                htmlFor='agent-schedule-provider-select'
                                className='AgentSchedulesPanel__label'
                            >
                                <FormattedMessage
                                    id='agent_harness.schedules.field.provider'
                                    defaultMessage='Provider'
                                />
                            </label>
                            <select
                                id='agent-schedule-provider-select'
                                className='form-control AgentSchedulesPanel__select'
                                value={formState.driver === 'acp' && formState.providerInstanceId ? `acp:${formState.providerInstanceId}` : formState.driver}
                                onChange={(e) => handleFormDriverChange(e.target.value)}
                                data-testid='agent-schedule-provider-select'
                            >
                                <option value=''>
                                    {formatMessage({
                                        id: 'agent_harness.schedules.field.provider_default',
                                        defaultMessage: 'Workspace default',
                                    })}
                                </option>
                                {selectableProviders.map((prov) => (
                                    <option
                                        key={prov.id}
                                        value={providerOptionValue(prov)}
                                    >
                                        {prov.display_name || getAgentDriverDisplayName(prov.driver_kind)}
                                    </option>
                                ))}
                                {formState.driver && !selectableProviders.some((p) => (
                                    formState.driver === 'acp' && formState.providerInstanceId ?
                                        p.id === formState.providerInstanceId :
                                        p.driver_kind === formState.driver
                                )) && (
                                    <option value={formState.driver === 'acp' && formState.providerInstanceId ? `acp:${formState.providerInstanceId}` : formState.driver}>
                                        {`${getAgentDriverDisplayName(formState.driver)} (currently unavailable)`}
                                    </option>
                                )}
                            </select>
                        </div>

                        <div className='AgentSchedulesPanel__field'>
                            <label
                                htmlFor='agent-schedule-model-select'
                                className='AgentSchedulesPanel__label'
                            >
                                <FormattedMessage
                                    id='agent_harness.schedules.field.model'
                                    defaultMessage='Model'
                                />
                            </label>
                            <select
                                id='agent-schedule-model-select'
                                className='form-control AgentSchedulesPanel__select'
                                value={formState.model}
                                disabled={!formState.driver && availableModels.length === 0}
                                onChange={(e) => setFormState((prev) => (prev ? {...prev, model: e.target.value} : prev))}
                                data-testid='agent-schedule-model-select'
                            >
                                <option value=''>
                                    {formatMessage({
                                        id: 'agent_harness.schedules.field.model_default',
                                        defaultMessage: 'Provider default',
                                    })}
                                </option>
                                {availableModels.map((m) => (
                                    <option
                                        key={m.id}
                                        value={m.id}
                                    >
                                        {m.display_name || m.id}
                                    </option>
                                ))}
                                {formState.model && !availableModels.some((m) => m.id === formState.model) && (
                                    <option value={formState.model}>
                                        {formState.model}
                                    </option>
                                )}
                            </select>
                        </div>
                    </div>

                    <div className='AgentSchedulesPanel__field'>
                        <span className='AgentSchedulesPanel__label'>
                            <FormattedMessage
                                id='agent_harness.schedules.field.execution_mode'
                                defaultMessage='Execution mode'
                            />
                        </span>
                        <div className='AgentSchedulesPanel__modeGrid'>
                            <button
                                type='button'
                                className={classNames('AgentSchedulesPanel__modeCard', {
                                    'AgentSchedulesPanel__modeCard--active': formState.runtimeMode === 'approval-required',
                                })}
                                aria-pressed={formState.runtimeMode === 'approval-required'}
                                onClick={() => setFormState((prev) => (prev ? {
                                    ...prev,
                                    runtimeMode: 'approval-required',
                                    runtimeModeModified: prev.runtimeModeModified || prev.runtimeMode !== 'approval-required',
                                } : prev))}
                                data-testid='agent-schedule-mode-ask'
                            >
                                <span className='AgentSchedulesPanel__modeName'>
                                    <FormattedMessage
                                        id='agent_harness.schedules.mode.ask_first'
                                        defaultMessage='Ask first'
                                    />
                                </span>
                                <span className='AgentSchedulesPanel__modeDesc'>
                                    <FormattedMessage
                                        id='agent_harness.schedules.mode.ask_first_desc'
                                        defaultMessage='Asks for confirmation before making changes'
                                    />
                                </span>
                            </button>
                            <button
                                type='button'
                                className={classNames('AgentSchedulesPanel__modeCard', {
                                    'AgentSchedulesPanel__modeCard--active': formState.runtimeMode === 'full-access',
                                })}
                                aria-pressed={formState.runtimeMode === 'full-access'}
                                onClick={() => setFormState((prev) => (prev ? {
                                    ...prev,
                                    runtimeMode: 'full-access',
                                    runtimeModeModified: prev.runtimeModeModified || prev.runtimeMode !== 'full-access',
                                } : prev))}
                                data-testid='agent-schedule-mode-auto'
                            >
                                <span className='AgentSchedulesPanel__modeName'>
                                    <FormattedMessage
                                        id='agent_harness.schedules.mode.autonomous'
                                        defaultMessage='Autonomous'
                                    />
                                </span>
                                <span className='AgentSchedulesPanel__modeDesc'>
                                    <FormattedMessage
                                        id='agent_harness.schedules.mode.autonomous_desc'
                                        defaultMessage='Runs end-to-end without waiting for approval'
                                    />
                                </span>
                            </button>
                        </div>
                    </div>

                    <div className='AgentSchedulesPanel__field'>
                        <label
                            htmlFor='agent-schedule-channel-select'
                            className='AgentSchedulesPanel__label'
                        >
                            <FormattedMessage
                                id='agent_harness.schedules.field.channel'
                                defaultMessage='Post results to (optional)'
                            />
                        </label>
                        <select
                            id='agent-schedule-channel-select'
                            className='form-control AgentSchedulesPanel__select'
                            value={formState.channelId}
                            onChange={(e) => setFormState((prev) => (prev ? {...prev, channelId: e.target.value} : prev))}
                            data-testid='agent-schedule-channel-select'
                        >
                            <option value=''>
                                {formatMessage({
                                    id: 'agent_harness.schedules.field.channel_dm',
                                    defaultMessage: 'Direct message (private)',
                                })}
                            </option>
                            {targetableChannels.map((ch) => (
                                <option
                                    key={ch.id}
                                    value={ch.id}
                                >
                                    {`${ch.type === 'P' ? 'Private: ' : '#'}${ch.display_name || ch.name}`}
                                </option>
                            ))}
                        </select>
                    </div>

                    <div className='AgentSchedulesPanel__formFooter'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-sm'
                            onClick={closeForm}
                            disabled={saving}
                            data-testid='agent-schedule-form-cancel'
                        >
                            <FormattedMessage
                                id='agent_harness.schedules.cancel'
                                defaultMessage='Cancel'
                            />
                        </button>
                        <button
                            type='submit'
                            className='btn btn-primary btn-sm'
                            disabled={!canSubmit}
                            data-testid='agent-schedule-form-submit'
                        >
                            {submitLabel}
                        </button>
                    </div>
                </form>
            </div>
        );
    }

    return (
        <div
            className='AgentSchedulesPanel'
            data-testid='agent-schedules-panel'
        >
            <div
                className='sr-only'
                role='status'
                aria-live='polite'
            >
                {statusNotice || ''}
            </div>

            {!hideToolbar && (
                <div className='AgentSchedulesPanel__header'>
                    <p className='AgentSchedulesPanel__intro'>
                        <FormattedMessage
                            id='agent_harness.schedules.intro'
                            defaultMessage='Run recurring tasks automatically on a schedule in your workspace.'
                        />
                    </p>
                    <div className='AgentSchedulesPanel__headerActions'>
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            onClick={() => loadSchedules(true)}
                            disabled={loading}
                            aria-label={formatMessage({
                                id: 'agent_harness.schedules.refresh',
                                defaultMessage: 'Refresh schedules',
                            })}
                            data-testid='agent-schedules-refresh-btn'
                        >
                            <RefreshIcon size={14}/>
                        </button>
                        <button
                            type='button'
                            className='btn btn-primary btn-xs'
                            onClick={openCreateForm}
                            data-testid='agent-schedules-new-btn'
                        >
                            <PlusIcon size={14}/>
                            <FormattedMessage
                                id='agent_harness.schedules.new_btn'
                                defaultMessage='New schedule'
                            />
                        </button>
                    </div>
                </div>
            )}

            {statusNotice && (
                <div
                    className='AgentSchedulesPanel__banner AgentSchedulesPanel__banner--info'
                    role='status'
                    data-testid='agent-schedules-notice'
                >
                    <span>{statusNotice}</span>
                </div>
            )}

            {(loadError || actionError) && (
                <div
                    className='AgentSchedulesPanel__banner AgentSchedulesPanel__banner--error'
                    role='alert'
                    data-testid='agent-schedules-error'
                >
                    <AlertCircleOutlineIcon size={16}/>
                    <span>{loadError || actionError}</span>
                    {loadError && (
                        <button
                            type='button'
                            className='btn btn-tertiary btn-xs'
                            onClick={() => loadSchedules(true)}
                        >
                            <FormattedMessage
                                id='agent_harness.schedules.retry'
                                defaultMessage='Retry'
                            />
                        </button>
                    )}
                </div>
            )}

            {loading && schedules.length === 0 && (
                <div
                    className='AgentSchedulesPanel__loading'
                    data-testid='agent-schedules-loading'
                >
                    <FormattedMessage
                        id='agent_harness.schedules.loading'
                        defaultMessage='Loading schedules…'
                    />
                </div>
            )}

            {!loading && schedules.length === 0 && !loadError && (
                <div
                    className='AgentSchedulesPanel__empty'
                    data-testid='agent-schedules-empty'
                >
                    <div className='AgentSchedulesPanel__emptyHeader'>
                        <CalendarOutlineIcon size={24}/>
                        <h4>
                            <FormattedMessage
                                id='agent_harness.schedules.empty_title'
                                defaultMessage='No schedules yet'
                            />
                        </h4>
                        <p>
                            <FormattedMessage
                                id='agent_harness.schedules.empty_subtitle'
                                defaultMessage='Start with a template below or create your own recurring task.'
                            />
                        </p>
                    </div>

                    <div className='AgentSchedulesPanel__templates'>
                        {STARTER_TEMPLATES.map((tpl) => (
                            <button
                                key={tpl.id}
                                type='button'
                                className='AgentSchedulesPanel__templateCard'
                                onClick={() => openTemplateForm(tpl)}
                                data-testid={`agent-schedule-template-${tpl.id}`}
                            >
                                <span className='AgentSchedulesPanel__templateTitle'>{tpl.title}</span>
                                <span className='AgentSchedulesPanel__templateMeta'>{tpl.description}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {schedules.length > 0 && (
                <div
                    className='AgentSchedulesPanel__list'
                    data-testid='agent-schedules-list'
                >
                    {schedules.map((schedule) => {
                        const status = getScheduleStatus(schedule);
                        const isBusy = busyScheduleId === schedule.id;
                        const isConfirmingDelete = confirmDeleteId === schedule.id;
                        const cadenceText = formatScheduleHuman(schedule);
                        const targetLabel = resolveTargetChannelLabel(schedule.channel_id);

                        return (
                            <div
                                key={schedule.id}
                                className={classNames('AgentSchedulesPanel__card', {
                                    'AgentSchedulesPanel__card--paused': !schedule.enabled,
                                    'AgentSchedulesPanel__card--error': status.key === 'error',
                                })}
                                data-testid={`agent-schedule-card-${schedule.id}`}
                            >
                                <div className='AgentSchedulesPanel__cardTop'>
                                    <div className='AgentSchedulesPanel__cardMain'>
                                        <div className='AgentSchedulesPanel__cardTitleRow'>
                                            <span className='AgentSchedulesPanel__cardTitle'>
                                                {schedule.title || 'Untitled schedule'}
                                            </span>
                                            <span
                                                className={classNames(
                                                    'AgentSchedulesPanel__statusBadge',
                                                    `AgentSchedulesPanel__statusBadge--${status.key}`,
                                                )}
                                                data-testid={`agent-schedule-status-${schedule.id}`}
                                            >
                                                {status.label}
                                            </span>
                                        </div>

                                        <div className='AgentSchedulesPanel__metaRow'>
                                            <span
                                                className='AgentSchedulesPanel__cadence'
                                                data-testid={`agent-schedule-cadence-${schedule.id}`}
                                            >
                                                <ClockOutlineIcon size={13}/>
                                                {cadenceText}
                                            </span>
                                            <span className='AgentSchedulesPanel__metaSep'>{'·'}</span>
                                            <span className='AgentSchedulesPanel__metaItem'>{targetLabel}</span>
                                            {schedule.driver && (
                                                <>
                                                    <span className='AgentSchedulesPanel__metaSep'>{'·'}</span>
                                                    <span className='AgentSchedulesPanel__metaItem AgentSchedulesPanel__providerChip'>
                                                        <AgentProviderIcon
                                                            driverKind={schedule.driver}
                                                            size={13}
                                                        />
                                                        {getAgentDriverDisplayName(schedule.driver)}
                                                        {schedule.model ? ` / ${schedule.model}` : ''}
                                                    </span>
                                                </>
                                            )}
                                            <span className='AgentSchedulesPanel__metaSep'>{'·'}</span>
                                            <span className='AgentSchedulesPanel__metaItem'>
                                                {getFriendlyModeLabel(schedule.runtime_mode)}
                                            </span>
                                        </div>
                                    </div>
                                </div>

                                <p className='AgentSchedulesPanel__promptPreview'>
                                    {schedule.prompt}
                                </p>

                                <div className='AgentSchedulesPanel__timestamps'>
                                    <span>
                                        <FormattedMessage
                                            id='agent_harness.schedules.next_run'
                                            defaultMessage='Next run: {time}'
                                            values={{
                                                time: schedule.enabled && schedule.next_run_at > 0 ?
                                                    formatTimestamp(schedule.next_run_at) :
                                                    formatMessage({id: 'agent_harness.schedules.status_paused', defaultMessage: 'Paused'}),
                                            }}
                                        />
                                    </span>
                                    <span>
                                        {schedule.last_run_at > 0 || schedule.last_run_id ? (
                                            <>
                                                <FormattedMessage
                                                    id='agent_harness.schedules.last_run_label'
                                                    defaultMessage='Last run: '
                                                />
                                                {schedule.last_run_id && currentTeam?.name ? (
                                                    <Link
                                                        to={getAgentRunRoute(currentTeam.name, schedule.last_run_id)}
                                                        className='AgentSchedulesPanel__runLink'
                                                        aria-label={formatMessage(
                                                            {
                                                                id: 'agent_harness.schedules.open_last_run_aria',
                                                                defaultMessage: 'Open latest run thread for {title}, {time}',
                                                            },
                                                            {
                                                                title: schedule.title || formatMessage({id: 'agent_harness.schedules.untitled', defaultMessage: 'Untitled schedule'}),
                                                                time: schedule.last_run_at > 0 ? formatTimestamp(schedule.last_run_at) : formatMessage({id: 'agent_harness.schedules.latest_run', defaultMessage: 'latest run'}),
                                                            },
                                                        )}
                                                        data-testid={`agent-schedule-last-run-link-${schedule.id}`}
                                                    >
                                                        <span>
                                                            {schedule.last_run_at > 0 ?
                                                                formatTimestamp(schedule.last_run_at) :
                                                                formatMessage({id: 'agent_harness.schedules.open_latest_run', defaultMessage: 'Open latest run'})}
                                                        </span>
                                                        <OpenInNewIcon size={12}/>
                                                    </Link>
                                                ) : (
                                                    <span>{formatTimestamp(schedule.last_run_at)}</span>
                                                )}
                                            </>
                                        ) : (
                                            <FormattedMessage
                                                id='agent_harness.schedules.no_runs_yet'
                                                defaultMessage='No runs yet'
                                            />
                                        )}
                                    </span>
                                </div>

                                {schedule.last_error && (
                                    <div
                                        className='AgentSchedulesPanel__errorBanner'
                                        role='alert'
                                        data-testid={`agent-schedule-last-error-${schedule.id}`}
                                    >
                                        <AlertCircleOutlineIcon size={14}/>
                                        <span>{schedule.last_error}</span>
                                    </div>
                                )}

                                <div className='AgentSchedulesPanel__cardActions'>
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs'
                                        disabled={isBusy}
                                        onClick={() => handleRunNow(schedule)}
                                        data-testid={`agent-schedule-run-${schedule.id}`}
                                    >
                                        <PlayOutlineIcon size={13}/>
                                        <FormattedMessage
                                            id='agent_harness.schedules.run_now'
                                            defaultMessage='Run now'
                                        />
                                    </button>
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs'
                                        disabled={isBusy}
                                        onClick={() => handleToggleEnabled(schedule)}
                                        data-testid={`agent-schedule-toggle-${schedule.id}`}
                                    >
                                        {schedule.enabled ? (
                                            <>
                                                <PauseIcon size={13}/>
                                                <FormattedMessage
                                                    id='agent_harness.schedules.pause'
                                                    defaultMessage='Pause'
                                                />
                                            </>
                                        ) : (
                                            <>
                                                <PlayOutlineIcon size={13}/>
                                                <FormattedMessage
                                                    id='agent_harness.schedules.resume'
                                                    defaultMessage='Resume'
                                                />
                                            </>
                                        )}
                                    </button>
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs'
                                        disabled={isBusy}
                                        onClick={() => openEditForm(schedule)}
                                        data-testid={`agent-schedule-edit-${schedule.id}`}
                                    >
                                        <PencilOutlineIcon size={13}/>
                                        <FormattedMessage
                                            id='agent_harness.schedules.edit'
                                            defaultMessage='Edit'
                                        />
                                    </button>
                                    <button
                                        type='button'
                                        className='btn btn-tertiary btn-xs AgentSchedulesPanel__deleteBtn'
                                        disabled={isBusy}
                                        onClick={() => setConfirmDeleteId(isConfirmingDelete ? null : schedule.id)}
                                        data-testid={`agent-schedule-delete-${schedule.id}`}
                                    >
                                        <TrashCanOutlineIcon size={13}/>
                                        <FormattedMessage
                                            id='agent_harness.schedules.delete'
                                            defaultMessage='Delete'
                                        />
                                    </button>
                                </div>

                                {isConfirmingDelete && (
                                    <div
                                        className='AgentSchedulesPanel__confirmBox'
                                        data-testid={`agent-schedule-confirm-delete-${schedule.id}`}
                                    >
                                        <p>
                                            <FormattedMessage
                                                id='agent_harness.schedules.delete_confirm_text'
                                                defaultMessage='Delete "{title}"? Future scheduled runs will stop.'
                                                values={{title: schedule.title || 'this schedule'}}
                                            />
                                        </p>
                                        <div className='AgentSchedulesPanel__confirmActions'>
                                            <button
                                                type='button'
                                                className='btn btn-tertiary btn-xs'
                                                disabled={isBusy}
                                                onClick={() => setConfirmDeleteId(null)}
                                                data-testid={`agent-schedule-confirm-cancel-${schedule.id}`}
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.schedules.cancel'
                                                    defaultMessage='Cancel'
                                                />
                                            </button>
                                            <button
                                                type='button'
                                                className='btn btn-danger btn-xs'
                                                disabled={isBusy}
                                                onClick={() => handleDeleteConfirmed(schedule)}
                                                data-testid={`agent-schedule-confirm-ok-${schedule.id}`}
                                            >
                                                <FormattedMessage
                                                    id='agent_harness.schedules.delete_confirm_btn'
                                                    defaultMessage='Delete schedule'
                                                />
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};

export default AgentSchedulesPanel;
