// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, type IntlShape, useIntl} from 'react-intl';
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
import {GenericModal} from '@mattermost/components';
import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentRuntimeMode,
    AgentSchedule,
} from '@mattermost/types/agent_harness';
import type {Channel} from '@mattermost/types/channels';

import {Preferences} from 'mattermost-redux/constants';
import {getAllChannels, getMyChannels} from 'mattermost-redux/selectors/entities/channels';
import {getConfig} from 'mattermost-redux/selectors/entities/general';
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
    getAgentHarnessDefaultRuntimeMode,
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
    nextScheduleTime,
    parseTimeHHMM,
    presetToScheduleTiming,
    scheduleTimingToPreset,
    validateCronExpression,
    weekdayLabel,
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

type Publication = {kind: 'save'; draft: ScheduleFormState} | {kind: 'run' | 'resume'; schedule: AgentSchedule};

type FriendlyExecutionMode = 'approval-required' | 'full-access';

type ScheduleStarterTemplate = {
    id: string;
    title: string;
    description: string;
    prompt: string;
    preset: SchedulePresetValue;
};

type ScheduleFormState = {
    editingId: string | null;
    title: string;
    prompt: string;
    preset: SchedulePresetValue;
    driver: AgentDriverKind | '';
    providerInstanceId: string;
    model: string;
    runtimeMode?: AgentRuntimeMode;
    channelId: string;
    enabled: boolean;
};

function scheduleTabs({formatMessage}: IntlShape): Array<{kind: SchedulePresetKind; label: string}> {
    return [
        {kind: 'daily', label: formatMessage({id: 'agent_harness.schedules.tab_daily', defaultMessage: 'Daily', description: 'Recurring task frequency option'})},
        {kind: 'weekdays', label: formatMessage({id: 'agent_harness.schedules.tab_weekdays', defaultMessage: 'Weekdays', description: 'Recurring task frequency option'})},
        {kind: 'weekly', label: formatMessage({id: 'agent_harness.schedules.tab_weekly', defaultMessage: 'Weekly', description: 'Recurring task frequency option'})},
        {kind: 'interval', label: formatMessage({id: 'agent_harness.schedules.tab_interval', defaultMessage: 'Interval', description: 'Recurring task frequency option'})},
        {kind: 'custom', label: formatMessage({id: 'agent_harness.schedules.tab_custom', defaultMessage: 'Custom', description: 'Recurring task frequency option'})},
    ];
}

function starterTemplates({formatMessage}: IntlShape): ScheduleStarterTemplate[] {
    return [
        {
            id: 'morning-digest',
            title: formatMessage({
                id: 'agent_harness.schedules.template.morning.title',
                defaultMessage: 'Morning team digest',
                description: 'Morning team digest schedule template title',
            }),
            description: formatMessage({
                id: 'agent_harness.schedules.template.morning.description',
                defaultMessage: 'Weekdays at 09:00 UTC · Summarize updates & blockers',
                description: 'Morning team digest schedule template description',
            }),
            prompt: formatMessage({
                id: 'agent_harness.schedules.template.morning.prompt',
                defaultMessage: 'Review recent messages and open threads, then summarize key updates, decisions, and blockers for the morning.',
                description: 'Morning team digest schedule template prompt',
            }),
            preset: {
                ...createDefaultPreset(),
                kind: 'weekdays',
                hour: 9,
                minute: 0,
            },
        },
        {
            id: 'friday-wrapup',
            title: formatMessage({
                id: 'agent_harness.schedules.template.friday.title',
                defaultMessage: 'Weekly Friday wrap-up',
                description: 'Weekly Friday wrap-up schedule template title',
            }),
            description: formatMessage({
                id: 'agent_harness.schedules.template.friday.description',
                defaultMessage: 'Every Friday at 16:00 UTC · Highlights & next week priorities',
                description: 'Weekly Friday wrap-up schedule template description',
            }),
            prompt: formatMessage({
                id: 'agent_harness.schedules.template.friday.prompt',
                defaultMessage: 'Compile a concise weekly wrap-up of completed work, key highlights, and top priorities for next week.',
                description: 'Weekly Friday wrap-up schedule template prompt',
            }),
            preset: {
                ...createDefaultPreset(),
                kind: 'weekly',
                weekday: 5,
                hour: 16,
                minute: 0,
            },
        },
        {
            id: 'daily-inbox-check',
            title: formatMessage({
                id: 'agent_harness.schedules.template.inbox.title',
                defaultMessage: 'Daily inbox/channel check',
                description: 'Daily inbox review schedule template title',
            }),
            description: formatMessage({
                id: 'agent_harness.schedules.template.inbox.description',
                defaultMessage: 'Every day at 08:30 UTC · Catch unanswered items early',
                description: 'Daily inbox review schedule template description',
            }),
            prompt: formatMessage({
                id: 'agent_harness.schedules.template.inbox.prompt',
                defaultMessage: 'Check recent messages for unanswered questions, action items, and anything needing my attention today.',
                description: 'Daily inbox review schedule template prompt',
            }),
            preset: {
                ...createDefaultPreset(),
                kind: 'daily',
                hour: 8,
                minute: 30,
            },
        },
    ];
}

function toFriendlyMode(mode: AgentRuntimeMode | undefined): FriendlyExecutionMode {
    if (mode === 'approval-required') {
        return 'approval-required';
    }
    return 'full-access';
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

function getScheduleStatus(schedule: AgentSchedule, {formatMessage}: IntlShape): {key: 'active' | 'paused' | 'error'; label: string} {
    if (!schedule.enabled) {
        return {key: 'paused', label: formatMessage({id: 'agent_harness.schedules.status_paused', defaultMessage: 'Paused'})};
    }
    if (schedule.last_error) {
        return {key: 'error', label: formatMessage({id: 'agent_harness.schedules.status_error', defaultMessage: 'Needs attention'})};
    }
    return {key: 'active', label: formatMessage({id: 'agent_harness.schedules.status_active', defaultMessage: 'Active'})};
}

function createEmptyFormState(defaultMode: AgentRuntimeMode, defaultProvider?: AgentProviderInstance): ScheduleFormState {
    const defaultModel = defaultProvider?.models?.find((m) => m.is_default)?.id || defaultProvider?.models?.[0]?.id || '';
    return {
        editingId: null,
        title: '',
        prompt: '',
        preset: createDefaultPreset(),
        driver: defaultProvider?.driver_kind || '',
        providerInstanceId: defaultProvider?.id || '',
        model: defaultModel,
        runtimeMode: defaultMode,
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
        runtimeMode: schedule.runtime_mode,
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
    const intl = useIntl();
    const {formatMessage, locale} = intl;
    const storeProviders = useSelector(getAgentProviders);
    const defaultMode = useSelector((state: GlobalState) => (getConfig(state).AgentHarnessDefaultRuntimeMode ?
        getAgentHarnessDefaultRuntimeMode(state) : 'approval-required'));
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

    // Two agents using the same provider may use different business accounts.
    const selectableProviders = useMemo(() => filterEligibleProviders(providers), [providers]);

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
    const [publication, setPublication] = useState<Publication>();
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
            return byId;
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

    const cronWarning = customCronValidation.code === 'min_interval' ? formatMessage({
        id: 'agent_harness.schedules.min_interval',
        defaultMessage: 'Leave at least 5 minutes between runs.',
        description: 'Validation when a recurring task would repeat too frequently',
    }) : formatMessage({
        id: 'agent_harness.schedules.invalid_cron',
        defaultMessage: 'Enter a valid 5-field cron expression.',
    });

    const formPreviewTiming = useMemo(() => {
        if (!formState) {
            return '';
        }
        if (formState.preset.kind === 'custom' && !customCronValidation.valid) {
            return '';
        }
        return formatScheduleHuman(presetToScheduleTiming(formState.preset), intl);
    }, [customCronValidation.valid, formState, intl]);

    const openCreateForm = useCallback(() => {
        setActionError(null);
        setStatusNotice(null);
        setConfirmDeleteId(null);
        setFormState(createEmptyFormState(defaultMode, selectableProviders[0]));
    }, [defaultMode, selectableProviders]);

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
        const base = createEmptyFormState(defaultMode, selectableProviders[0]);
        setFormState({
            ...base,
            title: template.title,
            prompt: template.prompt,
            preset: {...template.preset},
        });
    }, [defaultMode, selectableProviders]);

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

    const providerOptionValue = useCallback((prov: AgentProviderInstance) => {
        if (prov.driver_kind === 'acp' || selectableProviders.some((p) => p.driver_kind === prov.driver_kind && p.id !== prov.id)) {
            return prov.driver_kind + ':' + prov.id;
        }
        return prov.driver_kind;
    }, [selectableProviders]);

    const modes = selectedProvider?.capabilities?.runtime_modes;
    const supportsMode = (mode: AgentRuntimeMode) => !modes?.length || modes.includes(mode);
    const access = formState?.runtimeMode || defaultMode;
    const accessUnavailable = Boolean(formState && !supportsMode(access));
    const autonomousMode = (['full-access', 'auto', 'auto-accept-edits'] as AgentRuntimeMode[]).find(supportsMode);
    const agentMissing = Boolean(formState?.providerInstanceId && !selectableProviders.some((p) => p.id === formState.providerInstanceId));

    const handleFormDriverChange = useCallback((rawSelection: string) => {
        setFormState((prev) => {
            if (!prev) {
                return prev;
            }
            if (!rawSelection) {
                return {...prev, driver: '', providerInstanceId: '', model: ''};
            }
            const prov = selectableProviders.find((p) => providerOptionValue(p) === rawSelection);
            if (!prov) {
                return prev;
            }
            const defaultModel = prov.models?.find((m) => m.is_default)?.id || prov.models?.[0]?.id || '';
            return {
                ...prev,
                driver: prov.driver_kind,
                providerInstanceId: prov.id,
                model: defaultModel,
            };
        });
    }, [providerOptionValue, selectableProviders]);

    const saveSchedule = useCallback(async () => {
        if (!formState || saving || accessUnavailable || agentMissing) {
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
                setActionError(cronWarning);
                return;
            }
        }

        const timing = presetToScheduleTiming(formState.preset);
        const saveError = formatMessage({
            id: 'agent_harness.schedules.save_error',
            defaultMessage: 'Failed to save schedule.',
        });
        setSaving(true);
        setActionError(null);
        try {
            if (formState.editingId) {
                const res = await dispatch(updateAgentScheduleAction(formState.editingId, {
                    title: formState.title.trim(),
                    prompt: trimmedPrompt,
                    cron_expr: timing.cron_expr,
                    interval_seconds: timing.interval_seconds,
                    driver: (formState.driver || '') as AgentDriverKind,
                    provider_instance_id: formState.driver ? formState.providerInstanceId : '',
                    model: formState.driver ? formState.model.trim() : '',
                    cwd: '',
                    runtime_mode: formState.runtimeMode,
                    channel_id: formState.channelId,
                    enabled: formState.enabled,
                }));
                if (res?.error || !res?.data) {
                    throw res?.error || new Error(saveError);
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
                    throw res?.error || new Error(saveError);
                }
                onSchedulesChanged?.([res.data, ...schedules]);
                setStatusNotice(formatMessage({
                    id: 'agent_harness.schedules.created_notice',
                    defaultMessage: 'Schedule created.',
                }));
            }
            setFormState(null);
        } catch (err) {
            setActionError((err as Error)?.message || saveError);
        } finally {
            setSaving(false);
        }
    }, [dispatch, formState, formatMessage, onSchedulesChanged, schedules, accessUnavailable, agentMissing, saving, cronWarning]);

    const handleToggleEnabled = useCallback(async (schedule: AgentSchedule) => {
        const toggleError = formatMessage({
            id: 'agent_harness.schedules.toggle_error',
            defaultMessage: 'Failed to update schedule status.',
        });
        setBusyScheduleId(schedule.id);
        setActionError(null);
        setStatusNotice(null);
        try {
            const res = await dispatch(updateAgentScheduleAction(schedule.id, {enabled: !schedule.enabled}));
            if (res?.error || !res?.data) {
                throw res?.error || new Error(toggleError);
            }
            const updated = res.data;
            const nextList = schedules.map((item) => (item.id === updated.id ? updated : item));
            onSchedulesChanged?.(nextList);
            setStatusNotice(updated.enabled ?
                formatMessage({id: 'agent_harness.schedules.resumed_notice', defaultMessage: 'Schedule resumed.'}) :
                formatMessage({id: 'agent_harness.schedules.paused_notice', defaultMessage: 'Schedule paused.'}),
            );
        } catch (err) {
            setActionError((err as Error)?.message || toggleError);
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

    const handleFormSubmit = (event: React.FormEvent) => {
        event.preventDefault();
        if (formState?.enabled && formState.channelId) {
            setPublication({kind: 'save', draft: formState});
        } else {
            saveSchedule();
        }
    };

    const reviewPosting = () => {
        if (!publication) {
            return null;
        }
        const isRun = publication.kind === 'run';
        const reviewing = publication.kind === 'save' ? publication.draft : createFormStateFromSchedule(publication.schedule);
        const channel = allChannelsById[reviewing.channelId];
        const latest = schedules.find((item) => item.id === reviewing.editingId);
        const changed = publication.kind === 'save' ?
            formState !== publication.draft :
            !latest || latest.update_at !== publication.schedule.update_at || latest.channel_id !== reviewing.channelId || latest.prompt !== reviewing.prompt;
        const unavailable = !channel || Boolean(channel.delete_at) || !(channel.display_name || channel.name);
        const cancel = () => setPublication(undefined);
        const confirm = () => {
            if (unavailable || changed || saving || busyScheduleId) {
                return;
            }
            cancel();
            switch (publication.kind) {
            case 'save':
                saveSchedule();
                break;
            case 'run':
                handleRunNow(publication.schedule);
                break;
            case 'resume':
                handleToggleEnabled(publication.schedule);
                break;
            }
        };
        return (
            <GenericModal
                compassDesign={true}
                onHide={cancel}
                handleCancel={cancel}
                handleConfirm={confirm}
                autoFocusConfirmButton={false}
                isConfirmDisabled={unavailable || changed || saving || Boolean(busyScheduleId)}
                modalHeaderText={formatMessage({
                    id: 'agent_harness.schedules.confirm_target',
                    defaultMessage: 'Post to {channel}?',
                    description: 'Check who will see the full prompt and output of an agent task',
                }, {channel: resolveTargetChannelLabel(reviewing.channelId)})}
                confirmButtonText={isRun ? formatMessage({
                    id: 'agent_harness.schedules.confirm_run',
                    defaultMessage: 'Run and post',
                    description: 'Start an agent task immediately and share its prompt and result in a channel',
                }) : formatMessage({
                    id: 'agent_harness.schedules.confirm_enable',
                    defaultMessage: 'Enable posting',
                    description: 'Confirm that future agent tasks will post into this channel',
                })}
            >
                <p>
                    <FormattedMessage
                        id='agent_harness.schedules.channel_notice'
                        defaultMessage='Channel members will see the title, request and answer. Each request is posted under your name.'
                        description='The entire scheduled prompt is shared when a destination channel is selected'
                    />
                </p>
                <div className='AgentSchedulesPanel__publication'>
                    {reviewing.title && <strong>{reviewing.title}</strong>}
                    <div>{reviewing.prompt}</div>
                </div>
                {(unavailable || changed) && (
                    <p role='alert'>
                        <FormattedMessage
                            id='agent_harness.schedules.review_changed'
                            defaultMessage='The channel is unavailable or the task has changed. Close this window and check the schedule before continuing.'
                            description='The audience of the scheduled task is unknown or its contents were updated'
                        />
                    </p>
                )}
            </GenericModal>
        );
    };

    const intervalOptions = useMemo(() => {
        if (!formState || formState.preset.kind !== 'interval') {
            return INTERVAL_PRESET_OPTIONS;
        }
        const currentSecs = formState.preset.intervalSeconds;
        if (INTERVAL_PRESET_OPTIONS.some((opt) => opt.seconds === currentSecs)) {
            return INTERVAL_PRESET_OPTIONS;
        }
        return [
            {seconds: currentSecs},
            ...INTERVAL_PRESET_OPTIONS,
        ];
    }, [formState]);

    if (formState) {
        const providerValue = selectedProvider ? providerOptionValue(selectedProvider) : formState.driver;
        const nextRun = nextScheduleTime(formState.preset);
        const isEditing = Boolean(formState.editingId);
        const canSubmit = !saving && !accessUnavailable && !agentMissing &&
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
                {reviewPosting()}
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
                            {scheduleTabs(intl).map((tab) => (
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
                                                    {weekdayLabel(opt.value, intl)}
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
                                                {formatIntervalHuman(opt.seconds, intl)}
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
                                            {cronWarning}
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
                                        {nextRun && (
                                            <span className='AgentSchedulesPanel__localTime'>
                                                <FormattedMessage
                                                    id='agent_harness.schedules.local_time'
                                                    defaultMessage='Next in your time zone · {time}'
                                                    description='Next scheduled UTC wall time expressed as the user’s local date and time'
                                                    values={{time: formatTimestamp(nextRun.getTime())}}
                                                />
                                            </span>
                                        )}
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
                                    defaultMessage='Agent'
                                />
                            </label>
                            <select
                                id='agent-schedule-provider-select'
                                className='form-control AgentSchedulesPanel__select'
                                value={agentMissing ? 'unavailable' : providerValue}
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
                                {agentMissing && (
                                    <option
                                        disabled={true}
                                        value='unavailable'
                                    >
                                        {formatMessage({
                                            id: 'agent_harness.schedules.agent_unavailable',
                                            defaultMessage: 'Agent unavailable. Select another agent.',
                                            description: 'The account saved with a recurring task is no longer available',
                                        })}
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
                        {accessUnavailable && (
                            <p role='alert'>
                                <FormattedMessage
                                    id='agent_harness.schedules.check_access'
                                    defaultMessage='This agent does not support the selected access. Choose an available option before saving.'
                                    description='Prevent a changed agent from silently expanding access for scheduled tasks'
                                />
                            </p>
                        )}
                        <div className='AgentSchedulesPanel__modeGrid'>
                            <button
                                type='button'
                                className={classNames('AgentSchedulesPanel__modeCard', {
                                    'AgentSchedulesPanel__modeCard--active': !accessUnavailable && access === 'approval-required',
                                })}
                                aria-pressed={!accessUnavailable && access === 'approval-required'}
                                onClick={() => setFormState((prev) => (prev ? {
                                    ...prev,
                                    runtimeMode: 'approval-required',
                                } : prev))}
                                disabled={!supportsMode('approval-required')}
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
                                        defaultMessage='Waits for you when a service requires approval'
                                    />
                                </span>
                            </button>
                            <button
                                type='button'
                                className={classNames('AgentSchedulesPanel__modeCard', {
                                    'AgentSchedulesPanel__modeCard--active': !accessUnavailable && access !== 'approval-required',
                                })}
                                aria-pressed={!accessUnavailable && access !== 'approval-required'}
                                onClick={() => setFormState((prev) => (prev ? {
                                    ...prev,
                                    runtimeMode: access !== 'approval-required' && !accessUnavailable ? access : autonomousMode,
                                } : prev))}
                                disabled={!autonomousMode}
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
                                        defaultMessage='Can change data in connected services without asking you'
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
                                defaultMessage='Where the task and answer will appear'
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
                            {formState.channelId && !targetableChannels.some((ch) => ch.id === formState.channelId) && (
                                <option value={formState.channelId}>{resolveTargetChannelLabel(formState.channelId)}</option>
                            )}
                            {targetableChannels.map((ch) => (
                                <option
                                    key={ch.id}
                                    value={ch.id}
                                >
                                    {ch.type === 'P' ?
                                        formatMessage({id: 'agent_harness.schedules.private_channel', defaultMessage: 'Private channel · {name}', description: 'Private channel for publishing the scheduled request and answer'}, {name: ch.display_name || ch.name}) :
                                        '#' + (ch.display_name || ch.name)}
                                </option>
                            ))}
                        </select>
                        {formState.channelId && (
                            <div
                                className='AgentSchedulesPanel__channelNotice'
                                role='status'
                            >
                                <FormattedMessage
                                    id='agent_harness.schedules.channel_notice'
                                    defaultMessage='Channel members will see the title, request and answer. Each request is posted under your name.'
                                    description='The entire scheduled prompt is shared when a destination channel is selected'
                                />
                            </div>
                        )}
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
            {reviewPosting()}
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
                        {starterTemplates(intl).map((tpl) => (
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
                        const status = getScheduleStatus(schedule, intl);
                        const isBusy = busyScheduleId === schedule.id;
                        const isConfirmingDelete = confirmDeleteId === schedule.id;
                        const cadenceText = formatScheduleHuman(schedule, intl);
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
                                                {schedule.title || formatMessage({id: 'agent_harness.schedules.untitled', defaultMessage: 'Untitled schedule'})}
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
                                                {toFriendlyMode(schedule.runtime_mode || defaultMode) === 'full-access' ?
                                                    formatMessage({id: 'agent_harness.schedules.mode.autonomous', defaultMessage: 'Autonomous'}) :
                                                    formatMessage({id: 'agent_harness.schedules.mode.ask_first', defaultMessage: 'Ask first'})}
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
                                        onClick={() => (schedule.channel_id ? setPublication({kind: 'run', schedule}) : handleRunNow(schedule))}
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
                                        onClick={() => (schedule.channel_id && !schedule.enabled ? setPublication({kind: 'resume', schedule}) : handleToggleEnabled(schedule))}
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
                                            {schedule.title ? (
                                                <FormattedMessage
                                                    id='agent_harness.schedules.delete_confirm_text'
                                                    defaultMessage='Delete "{title}"? Future scheduled runs will stop.'
                                                    values={{title: schedule.title}}
                                                />
                                            ) : (
                                                <FormattedMessage
                                                    id='agent_harness.schedules.delete_confirm_untitled'
                                                    defaultMessage='Delete this schedule? Future scheduled runs will stop.'
                                                    description='Delete confirmation for a schedule without a title.'
                                                />
                                            )}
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
