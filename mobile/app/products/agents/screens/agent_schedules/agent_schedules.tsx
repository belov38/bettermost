// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {useIntl} from 'react-intl';
import {
    Platform,
    Pressable,
    RefreshControl,
    ScrollView,
    Text,
    TextInput,
    View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {switchToThread} from '@actions/local/thread';
import {fetchMyChannel} from '@actions/remote/channel';
import {fetchPostThread} from '@actions/remote/post';
import {
    createHarnessSchedule,
    deleteHarnessSchedule,
    fetchHarnessProviders,
    fetchHarnessRunDetail,
    fetchHarnessSchedules,
    runHarnessScheduleNow,
    updateHarnessSchedule,
} from '@agents/actions/remote/harness';
import {TOUCH_TARGET_SIZE} from '@agents/constants';
import {isProviderEligible} from '@agents/provider_eligibility';
import {
    useHarnessSchedules,
    useHarnessSchedulesSummary,
    useHarnessState,
} from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import Loading from '@components/loading';
import {Screens} from '@constants';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {navigateBack} from '@screens/navigation';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import {
    createDefaultPreset,
    formatScheduleHuman,
    formatScheduleTimestamp,
    formatTimeHHMM,
    INTERVAL_PRESET_OPTIONS,
    parseTimeHHMM,
    presetToScheduleTiming,
    scheduleTimingToPreset,
    validateCronExpression,
    WEEKDAY_NAMES,
    type SchedulePresetKind,
    type SchedulePresetValue,
    type ScheduleWeekday,
} from './schedule_presets';

import type {
    AgentDriverKind,
    AgentProviderInstance,
    AgentRuntimeMode,
    AgentSchedule,
    UpdateAgentScheduleInput,
} from '@agents/types';

type Props = {
    isHarnessEnabled: boolean;
};

type FriendlyMode = 'approval-required' | 'full-access';

type FormState = {
    editingId: string | null;
    originalSchedule?: AgentSchedule;
    title: string;
    prompt: string;
    preset: SchedulePresetValue;
    timeInput: string;
    driver: AgentDriverKind | '';
    providerInstanceId: string;
    model: string;
    runtimeMode: FriendlyMode | null;
    runtimeModeModified: boolean;
    timingModified: boolean;
    enabled: boolean;
};

type StarterTemplate = {
    id: string;
    title: string;
    subtitle: string;
    prompt: string;
    preset: SchedulePresetValue;
    runtimeMode: FriendlyMode;
};

const STARTER_TEMPLATES: StarterTemplate[] = [
    {
        id: 'morning-digest',
        title: 'Morning team digest',
        subtitle: 'Weekdays at 09:00 UTC · Summarize updates & blockers',
        prompt: 'Review recent updates and blockers, then post a concise morning digest with key action items.',
        preset: {...createDefaultPreset(), kind: 'weekdays', hour: 9, minute: 0},
        runtimeMode: 'full-access',
    },
    {
        id: 'friday-wrapup',
        title: 'Weekly Friday wrap-up',
        subtitle: 'Every Friday at 16:00 UTC · Highlights & next week priorities',
        prompt: 'Write a crisp weekly wrap-up highlighting wins, open questions, and top priorities for next week.',
        preset: {...createDefaultPreset(), kind: 'weekly', weekday: 5, hour: 16, minute: 0},
        runtimeMode: 'full-access',
    },
    {
        id: 'daily-inbox-check',
        title: 'Daily inbox check',
        subtitle: 'Every day at 08:30 UTC · Catch unanswered items early',
        prompt: 'Check for unanswered questions or urgent threads from the last 24 hours and list what needs attention.',
        preset: {...createDefaultPreset(), kind: 'daily', hour: 8, minute: 30},
        runtimeMode: 'full-access',
    },
];

function getFriendlyModeLabel(mode?: AgentRuntimeMode): string {
    if (!mode) {
        return 'Workspace default';
    }
    if (mode === 'approval-required') {
        return 'Ask first';
    }
    if (mode === 'full-access') {
        return 'Autonomous';
    }
    if (mode === 'auto-accept-edits') {
        return 'Auto-accept edits';
    }
    if (mode === 'auto') {
        return 'Auto';
    }
    return mode;
}

function getDriverLabel(driver?: AgentDriverKind): string {
    if (driver === 'claude') {
        return 'Claude';
    }
    if (driver === 'codex') {
        return 'Codex';
    }
    if (driver === 'opencode') {
        return 'OpenCode';
    }
    if (driver === 'antigravity') {
        return 'Antigravity';
    }
    if (driver === 'acp') {
        return 'ACP';
    }
    return 'Workspace default';
}

function createEmptyForm(defaultProvider?: AgentProviderInstance): FormState {
    const preset = createDefaultPreset();
    const defaultModel = defaultProvider?.models?.find((m) => m.is_default)?.id || defaultProvider?.models?.[0]?.id || '';
    return {
        editingId: null,
        title: '',
        prompt: '',
        preset,
        timeInput: formatTimeHHMM(preset.hour, preset.minute),
        driver: defaultProvider?.driver_kind || '',
        providerInstanceId: defaultProvider?.id || '',
        model: defaultProvider ? defaultModel : '',
        runtimeMode: 'full-access',
        runtimeModeModified: false,
        timingModified: false,
        enabled: true,
    };
}

function createEditForm(schedule: AgentSchedule): FormState {
    const preset = scheduleTimingToPreset(schedule);
    let runtimeMode: FriendlyMode | null = null;
    if (schedule.runtime_mode === 'approval-required') {
        runtimeMode = 'approval-required';
    } else if (schedule.runtime_mode === 'full-access') {
        runtimeMode = 'full-access';
    }
    return {
        editingId: schedule.id,
        originalSchedule: schedule,
        title: schedule.title || '',
        prompt: schedule.prompt || '',
        preset,
        timeInput: formatTimeHHMM(preset.hour, preset.minute),
        driver: schedule.driver || '',
        providerInstanceId: schedule.provider_instance_id || '',
        model: schedule.model || '',
        runtimeMode,
        runtimeModeModified: false,
        timingModified: false,
        enabled: schedule.enabled,
    };
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.sidebarBg,
    },
    headerContainer: {
        backgroundColor: theme.sidebarBg,
    },
    headerContent: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 54,
        paddingHorizontal: 8,
    },
    headerSide: {
        width: 56,
        flexDirection: 'row',
        alignItems: 'center',
    },
    headerSideRight: {
        justifyContent: 'flex-end',
    },
    headerIconButton: {
        padding: 10,
    },
    headerCenter: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerTitle: {
        color: theme.sidebarText,
        ...typography('Heading', 300),
    },
    headerSubtitle: {
        color: changeOpacity(theme.sidebarText, 0.7),
        ...typography('Body', 50),
    },
    mainContent: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
        overflow: 'hidden',
    },
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: theme.centerChannelBg,
    },
    scrollContent: {
        padding: 16,
        gap: 12,
    },
    alertError: {
        padding: 12,
        borderRadius: 8,
        backgroundColor: changeOpacity(theme.errorTextColor, 0.12),
        borderLeftWidth: 3,
        borderLeftColor: theme.errorTextColor,
    },
    alertErrorText: {
        color: theme.errorTextColor,
        ...typography('Body', 75),
    },
    alertNotice: {
        padding: 12,
        borderRadius: 8,
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.12),
        borderLeftWidth: 3,
        borderLeftColor: theme.onlineIndicator,
    },
    alertNoticeText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75),
    },
    emptyBox: {
        alignItems: 'center',
        paddingVertical: 20,
        paddingHorizontal: 12,
        gap: 8,
    },
    emptyTitle: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...typography('Heading', 200),
    },
    emptyDesc: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        textAlign: 'center',
        ...typography('Body', 100),
    },
    templateCard: {
        width: '100%',
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 4,
    },
    templateTitle: {
        color: theme.centerChannelColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    templateSub: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...typography('Body', 75),
    },
    card: {
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: theme.centerChannelBg,
        gap: 8,
    },
    cardPaused: {
        opacity: 0.78,
    },
    cardError: {
        borderColor: changeOpacity(theme.awayIndicator, 0.55),
    },
    cardHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    cardTitle: {
        flex: 1,
        color: theme.centerChannelColor,
        ...typography('Heading', 200),
    },
    statusBadge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 10,
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.16),
    },
    statusBadgePaused: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
    },
    statusBadgeError: {
        backgroundColor: changeOpacity(theme.awayIndicator, 0.22),
    },
    statusBadgeText: {
        color: theme.centerChannelColor,
        ...typography('Body', 50, 'SemiBold'),
    },
    metaLine: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 75),
    },
    cadenceBold: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    promptPreview: {
        color: theme.centerChannelColor,
        ...typography('Body', 100),
    },
    timestampsBox: {
        gap: 4,
        paddingTop: 4,
    },
    timestampText: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...typography('Body', 75),
    },
    runLinkRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 4,
    },
    runLinkBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    runLinkText: {
        color: theme.linkColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    errorBanner: {
        padding: 8,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.errorTextColor, 0.1),
    },
    errorBannerText: {
        color: theme.errorTextColor,
        ...typography('Body', 75),
    },
    actionsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
        marginTop: 4,
    },
    actionBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.buttonBg, 0.1),
        minHeight: TOUCH_TARGET_SIZE - 10,
    },
    actionBtnText: {
        color: theme.buttonBg,
        ...typography('Body', 75, 'SemiBold'),
    },
    dangerBtn: {
        backgroundColor: changeOpacity(theme.errorTextColor, 0.12),
    },
    dangerBtnText: {
        color: theme.errorTextColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    confirmBox: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: changeOpacity(theme.errorTextColor, 0.08),
        gap: 8,
    },
    confirmText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75),
    },
    fieldGroup: {
        gap: 6,
    },
    fieldLabel: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    input: {
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        borderRadius: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        color: theme.centerChannelColor,
        backgroundColor: theme.centerChannelBg,
        ...typography('Body', 100),
    },
    multilineInput: {
        minHeight: 88,
        textAlignVertical: 'top',
    },
    chipRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
    },
    chip: {
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        backgroundColor: theme.centerChannelBg,
    },
    chipActive: {
        borderColor: theme.buttonBg,
        backgroundColor: changeOpacity(theme.buttonBg, 0.14),
    },
    chipText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75),
    },
    chipTextActive: {
        color: theme.buttonBg,
        ...typography('Body', 75, 'SemiBold'),
    },
    previewPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        padding: 10,
        borderRadius: 8,
        backgroundColor: changeOpacity(theme.buttonBg, 0.08),
    },
    previewText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    primaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: theme.buttonBg,
        borderRadius: 6,
        paddingVertical: 10,
        paddingHorizontal: 16,
        minHeight: TOUCH_TARGET_SIZE - 4,
    },
    primaryBtnText: {
        color: theme.buttonColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    secondaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderRadius: 6,
        paddingVertical: 10,
        paddingHorizontal: 16,
        minHeight: TOUCH_TARGET_SIZE - 4,
    },
    secondaryBtnText: {
        color: theme.centerChannelColor,
        ...typography('Body', 100, 'SemiBold'),
    },
    disabled: {
        opacity: 0.5,
    },
}));

const PRESET_TABS: Array<{kind: SchedulePresetKind; label: string}> = [
    {kind: 'daily', label: 'Daily'},
    {kind: 'weekdays', label: 'Weekdays'},
    {kind: 'weekly', label: 'Weekly'},
    {kind: 'interval', label: 'Interval'},
    {kind: 'custom', label: 'Custom'},
];

const AgentSchedulesScreen: React.FC<Props> = ({isHarnessEnabled}) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const insets = useSafeAreaInsets();
    const styles = getStyleSheet(theme);

    const harnessState = useHarnessState(serverUrl);
    const schedules = useHarnessSchedules(serverUrl);
    const summary = useHarnessSchedulesSummary(serverUrl);

    const eligibleProviders = useMemo(() => {
        const seen = new Set<AgentDriverKind>();
        const out: AgentProviderInstance[] = [];
        for (const p of harnessState.providers) {
            if (isProviderEligible(p) && (p.driver_kind === 'acp' || !seen.has(p.driver_kind))) {
                seen.add(p.driver_kind);
                out.push(p);
            }
        }
        return out;
    }, [harnessState.providers]);

    const [refreshing, setRefreshing] = useState(false);
    const [formState, setFormState] = useState<FormState | null>(null);
    const [saving, setSaving] = useState(false);
    const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const setScheduleBusy = useCallback((scheduleId: string, busy: boolean) => {
        setBusyIds((prev) => {
            if (busy) {
                return {...prev, [scheduleId]: true};
            }
            if (!prev[scheduleId]) {
                return prev;
            }
            const next = {...prev};
            delete next[scheduleId];
            return next;
        });
    }, []);

    const exit = useCallback(() => {
        if (formState) {
            setFormState(null);
            return;
        }
        navigateBack();
    }, [formState]);

    useAndroidHardwareBackHandler(Screens.AGENT_SCHEDULES, exit);

    useEffect(() => {
        if (!isHarnessEnabled) {
            return;
        }
        fetchHarnessSchedules(serverUrl);
        fetchHarnessProviders(serverUrl);
    }, [isHarnessEnabled, serverUrl]);

    const handleRefresh = useCallback(async () => {
        setRefreshing(true);
        setActionError(null);
        await Promise.all([
            fetchHarnessSchedules(serverUrl, {force: true}),
            fetchHarnessProviders(serverUrl),
        ]);
        setRefreshing(false);
    }, [serverUrl]);

    const openCreateForm = useCallback(() => {
        setActionError(null);
        setNotice(null);
        setConfirmDeleteId(null);
        setFormState(createEmptyForm(eligibleProviders[0]));
    }, [eligibleProviders]);

    const openTemplate = useCallback((template: StarterTemplate) => {
        setActionError(null);
        setNotice(null);
        setConfirmDeleteId(null);
        const base = createEmptyForm(eligibleProviders[0]);
        setFormState({
            ...base,
            title: template.title,
            prompt: template.prompt,
            preset: {...template.preset},
            timeInput: formatTimeHHMM(template.preset.hour, template.preset.minute),
            runtimeMode: template.runtimeMode,
        });
    }, [eligibleProviders]);

    const handleSaveForm = useCallback(async () => {
        if (!formState) {
            return;
        }
        const trimmedPrompt = formState.prompt.trim();
        if (!trimmedPrompt) {
            setActionError(intl.formatMessage({
                id: 'agents.schedules.prompt_required',
                defaultMessage: 'Enter instructions for what the agent should do.',
            }));
            return;
        }
        const shouldValidateTiming = !formState.editingId || formState.timingModified;
        const needsTime = formState.preset.kind === 'daily' || formState.preset.kind === 'weekdays' || formState.preset.kind === 'weekly';
        if (shouldValidateTiming && needsTime && !parseTimeHHMM(formState.timeInput)) {
            setActionError(intl.formatMessage({
                id: 'agents.schedules.time_invalid',
                defaultMessage: 'Enter a valid 24-hour time in HH:MM format (e.g. 09:00).',
            }));
            return;
        }
        if (shouldValidateTiming && formState.preset.kind === 'custom') {
            const check = validateCronExpression(formState.preset.customCron);
            if (!check.valid) {
                setActionError(check.error || 'Enter a valid 5-field cron expression.');
                return;
            }
        }

        const timing = presetToScheduleTiming(formState.preset);
        setSaving(true);
        setActionError(null);
        setNotice(null);

        if (formState.editingId) {
            const orig = formState.originalSchedule;
            const patch: UpdateAgentScheduleInput = {};
            const nextTitle = formState.title.trim();
            const nextDriver = formState.driver || '';
            const nextProviderInstanceId = formState.driver ? (formState.providerInstanceId || '') : '';
            const nextModel = formState.model.trim();
            const nextCron = (timing.cron_expr || '').trim();
            const nextInterval = timing.interval_seconds || 0;

            if (!orig || nextTitle !== (orig.title || '')) {
                patch.title = nextTitle;
            }
            if (!orig || trimmedPrompt !== (orig.prompt || '')) {
                patch.prompt = trimmedPrompt;
            }
            const origCron = (orig?.cron_expr || '').trim();
            const origInterval = orig?.interval_seconds || 0;
            if (!orig || (formState.timingModified && (nextCron !== origCron || nextInterval !== origInterval))) {
                if (nextCron) {
                    patch.cron_expr = nextCron;
                    patch.interval_seconds = 0;
                } else {
                    patch.cron_expr = '';
                    patch.interval_seconds = nextInterval;
                }
            }
            const origDriver = orig?.driver || '';
            const origProviderInstanceId = orig?.provider_instance_id || '';
            const origModel = orig?.model || '';
            if (!orig || nextDriver !== origDriver) {
                patch.driver = nextDriver;
            }
            if (!orig || nextProviderInstanceId !== origProviderInstanceId || nextDriver !== origDriver) {
                patch.provider_instance_id = nextProviderInstanceId;
            }
            if (!orig || nextModel !== origModel || nextDriver !== origDriver || nextProviderInstanceId !== origProviderInstanceId) {
                patch.model = nextModel;
            }
            if (formState.runtimeModeModified && formState.runtimeMode !== null && formState.runtimeMode !== (orig?.runtime_mode || '')) {
                patch.runtime_mode = formState.runtimeMode;
            }
            if (!orig || formState.enabled !== orig.enabled) {
                patch.enabled = formState.enabled;
            }

            if (Object.keys(patch).length === 0) {
                setSaving(false);
                setFormState(null);
                return;
            }

            const res = await updateHarnessSchedule(serverUrl, formState.editingId, patch);
            setSaving(false);
            if (res.error) {
                setActionError(res.error);
                return;
            }
            setNotice(intl.formatMessage({id: 'agents.schedules.updated', defaultMessage: 'Schedule updated.'}));
            setFormState(null);
        } else {
            const res = await createHarnessSchedule(serverUrl, {
                title: formState.title.trim(),
                prompt: trimmedPrompt,
                cron_expr: timing.cron_expr,
                interval_seconds: timing.interval_seconds,
                driver: formState.driver || undefined,
                provider_instance_id: formState.driver && formState.providerInstanceId ? formState.providerInstanceId : undefined,
                model: formState.driver ? formState.model.trim() : '',
                cwd: '',
                runtime_mode: formState.runtimeMode || 'full-access',
                enabled: true,
            });
            setSaving(false);
            if (res.error) {
                setActionError(res.error);
                return;
            }
            setNotice(intl.formatMessage({id: 'agents.schedules.created', defaultMessage: 'Schedule created.'}));
            setFormState(null);
        }
    }, [formState, intl, serverUrl]);

    const handleRunNow = useCallback(async (schedule: AgentSchedule) => {
        setScheduleBusy(schedule.id, true);
        setActionError(null);
        setNotice(null);
        const res = await runHarnessScheduleNow(serverUrl, schedule.id);
        setScheduleBusy(schedule.id, false);
        if (res.error) {
            setActionError(res.error);
            return;
        }
        setNotice(intl.formatMessage({
            id: 'agents.schedules.run_started',
            defaultMessage: 'Scheduled run started.',
        }));
    }, [intl, serverUrl, setScheduleBusy]);

    const handleToggleEnabled = useCallback(async (schedule: AgentSchedule) => {
        setScheduleBusy(schedule.id, true);
        setActionError(null);
        setNotice(null);
        const res = await updateHarnessSchedule(serverUrl, schedule.id, {enabled: !schedule.enabled});
        setScheduleBusy(schedule.id, false);
        if (res.error) {
            setActionError(res.error);
            return;
        }
        setNotice(schedule.enabled ?intl.formatMessage({id: 'agents.schedules.paused', defaultMessage: 'Schedule paused.'}) :intl.formatMessage({id: 'agents.schedules.resumed', defaultMessage: 'Schedule resumed.'}));
    }, [intl, serverUrl, setScheduleBusy]);

    const handleConfirmDelete = useCallback(async (scheduleId: string) => {
        setScheduleBusy(scheduleId, true);
        setActionError(null);
        setNotice(null);
        const res = await deleteHarnessSchedule(serverUrl, scheduleId);
        setScheduleBusy(scheduleId, false);
        setConfirmDeleteId(null);
        if (res.error) {
            setActionError(res.error);
            return;
        }
        setNotice(intl.formatMessage({id: 'agents.schedules.deleted', defaultMessage: 'Schedule deleted.'}));
    }, [intl, serverUrl, setScheduleBusy]);

    const handleOpenLastRun = useCallback(async (schedule: AgentSchedule) => {
        if (!schedule.last_run_id) {
            return;
        }
        setScheduleBusy(schedule.id, true);
        setActionError(null);
        try {
            const res = await fetchHarnessRunDetail(serverUrl, schedule.last_run_id);
            const rootPostId = res.data?.thread?.root_post_id || res.data?.run?.trigger_post_id || res.data?.run?.response_post_id;
            if (!rootPostId) {
                setActionError(intl.formatMessage({
                    id: 'agents.schedules.run_unavailable',
                    defaultMessage: 'Run thread unavailable. It may have been deleted or is no longer accessible.',
                }));
                return;
            }
            const postRes = await fetchPostThread(serverUrl, rootPostId);
            const targetPost = postRes.error ? undefined : postRes.posts?.find((p) => p.id === rootPostId && !p.delete_at);
            if (!targetPost) {
                setActionError(intl.formatMessage({
                    id: 'agents.schedules.run_unavailable',
                    defaultMessage: 'Run thread unavailable. It may have been deleted or is no longer accessible.',
                }));
                return;
            }
            const resolvedRootId = targetPost.root_id || targetPost.id;
            if (targetPost.channel_id) {
                await fetchMyChannel(serverUrl, '', targetPost.channel_id);
            }
            const switchRes = await switchToThread(serverUrl, resolvedRootId, false);
            if (switchRes?.error) {
                setActionError(intl.formatMessage({
                    id: 'agents.schedules.run_unavailable',
                    defaultMessage: 'Run thread unavailable. It may have been deleted or is no longer accessible.',
                }));
            }
        } finally {
            setScheduleBusy(schedule.id, false);
        }
    }, [intl, serverUrl, setScheduleBusy]);

    const selectedProvider = useMemo(() => {
        if (!formState?.driver) {
            return undefined;
        }
        if (formState.providerInstanceId) {
            const byId = eligibleProviders.find((p) => p.id === formState.providerInstanceId);
            if (byId) {
                return byId;
            }
        }
        return eligibleProviders.find((p) => p.driver_kind === formState.driver);
    }, [eligibleProviders, formState?.driver, formState?.providerInstanceId]);

    const timeValidation = useMemo(() => {
        if (!formState || (formState.editingId && !formState.timingModified)) {
            return {valid: true};
        }
        const needsTime = formState.preset.kind === 'daily' || formState.preset.kind === 'weekdays' || formState.preset.kind === 'weekly';
        if (!needsTime) {
            return {valid: true};
        }
        if (!parseTimeHHMM(formState.timeInput)) {
            return {
                valid: false,
                error: 'Enter a valid 24-hour time in HH:MM format (e.g. 09:00).',
            };
        }
        return {valid: true};
    }, [formState]);

    const cronValidation = useMemo(() => {
        if (!formState || formState.preset.kind !== 'custom' || (formState.editingId && !formState.timingModified)) {
            return {valid: true};
        }
        return validateCronExpression(formState.preset.customCron);
    }, [formState]);

    const previewCadence = useMemo(() => {
        if (!formState) {
            return '';
        }
        if (!timeValidation.valid) {
            return '';
        }
        if (formState.preset.kind === 'custom' && !cronValidation.valid) {
            return '';
        }
        return formatScheduleHuman(presetToScheduleTiming(formState.preset));
    }, [cronValidation.valid, formState, timeValidation.valid]);

    const subtitleText = useMemo(() => {
        if (!summary.loaded) {
            return '';
        }
        if (summary.total === 0) {
            return intl.formatMessage({id: 'agents.schedules.subtitle_empty', defaultMessage: 'Recurring agent tasks'});
        }
        return intl.formatMessage(
            {id: 'agents.schedules.subtitle_count', defaultMessage: '{total, plural, =1 {1 schedule} other {{total} schedules}} · {active} active'},
            {total: summary.total, active: summary.active},
        );
    }, [intl, summary.active, summary.loaded, summary.total]);

    if (!isHarnessEnabled) {
        return (
            <View
                style={styles.container}
                testID='agent_schedules.disabled'
            >
                <View style={[styles.headerContainer, {paddingTop: insets.top}]}>
                    <View style={styles.headerContent}>
                        <View style={styles.headerSide}>
                            <Pressable
                                onPress={navigateBack}
                                style={styles.headerIconButton}
                                testID='agent_schedules.back_button'
                            >
                                <CompassIcon
                                    name={Platform.OS === 'ios' ? 'chevron-left' : 'arrow-left'}
                                    size={24}
                                    color={theme.sidebarText}
                                />
                            </Pressable>
                        </View>
                        <View style={styles.headerCenter}>
                            <FormattedText
                                id='agents.schedules.title'
                                defaultMessage='Schedules'
                                style={styles.headerTitle}
                            />
                        </View>
                        <View style={styles.headerSide}/>
                    </View>
                </View>
                <View style={styles.mainContent}>
                    <View style={styles.emptyBox}>
                        <FormattedText
                            id='agents.schedules.not_enabled'
                            defaultMessage='AI Agent schedules are not enabled on this server.'
                            style={styles.emptyDesc}
                        />
                    </View>
                </View>
            </View>
        );
    }

    const showLoadingSpinner = harnessState.schedulesLoading && !harnessState.schedulesLoaded && schedules.length === 0;

    let headerTitleText = intl.formatMessage({id: 'agents.schedules.title', defaultMessage: 'Schedules'});
    if (formState) {
        headerTitleText = formState.editingId ?intl.formatMessage({id: 'agents.schedules.edit_title', defaultMessage: 'Edit schedule'}) :intl.formatMessage({id: 'agents.schedules.new_title', defaultMessage: 'New schedule'});
    }

    let submitBtnLabel = 'Create schedule';
    if (saving) {
        submitBtnLabel = 'Saving…';
    } else if (formState?.editingId) {
        submitBtnLabel = 'Save changes';
    }

    return (
        <View
            style={styles.container}
            testID='agent_schedules.screen'
        >
            <View style={[styles.headerContainer, {paddingTop: insets.top}]}>
                <View style={styles.headerContent}>
                    <View style={styles.headerSide}>
                        <Pressable
                            onPress={exit}
                            accessibilityRole='button'
                            accessibilityLabel={formState ? 'Back to schedules' : 'Back'}
                            style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                            testID='agent_schedules.back_button'
                        >
                            <CompassIcon
                                name={Platform.OS === 'ios' ? 'chevron-left' : 'arrow-left'}
                                size={24}
                                color={theme.sidebarText}
                            />
                        </Pressable>
                    </View>
                    <View style={styles.headerCenter}>
                        <Text
                            style={styles.headerTitle}
                            numberOfLines={1}
                        >
                            {headerTitleText}
                        </Text>
                        {!formState && Boolean(subtitleText) && (
                            <Text style={styles.headerSubtitle}>{subtitleText}</Text>
                        )}
                    </View>
                    <View style={[styles.headerSide, styles.headerSideRight]}>
                        {!formState && (
                            <Pressable
                                onPress={openCreateForm}
                                accessibilityRole='button'
                                accessibilityLabel={intl.formatMessage({id: 'agents.schedules.new', defaultMessage: 'New schedule'})}
                                style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                                testID='agent_schedules.create_button'
                            >
                                <CompassIcon
                                    name='plus'
                                    size={22}
                                    color={theme.sidebarText}
                                />
                            </Pressable>
                        )}
                    </View>
                </View>
            </View>

            <View style={styles.mainContent}>
                {showLoadingSpinner && (
                    <View style={styles.loadingContainer}>
                        <Loading color={theme.buttonBg}/>
                    </View>
                )}
                {!showLoadingSpinner && formState && (
                    <ScrollView
                        contentContainerStyle={[styles.scrollContent, {paddingBottom: insets.bottom + 24}]}
                        keyboardShouldPersistTaps='handled'
                        testID='agent_schedules.form'
                    >
                        {Boolean(actionError) && (
                            <View
                                style={styles.alertError}
                                testID='agent_schedules.error_alert'
                            >
                                <Text style={styles.alertErrorText}>{actionError}</Text>
                            </View>
                        )}

                        <View style={styles.fieldGroup}>
                            <Text style={styles.fieldLabel}>{'Title'}</Text>
                            <TextInput
                                style={styles.input}
                                value={formState.title}
                                onChangeText={(title) => setFormState((prev) => (prev ? {...prev, title} : prev))}
                                placeholder='e.g. Morning team digest'
                                placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.45)}
                                testID='agent_schedules.form.title'
                            />
                        </View>

                        <View style={styles.fieldGroup}>
                            <Text style={styles.fieldLabel}>{'Instructions'}</Text>
                            <TextInput
                                style={[styles.input, styles.multilineInput]}
                                value={formState.prompt}
                                onChangeText={(prompt) => setFormState((prev) => (prev ? {...prev, prompt} : prev))}
                                placeholder='What should the agent do on each run?'
                                placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.45)}
                                multiline={true}
                                testID='agent_schedules.form.prompt'
                            />
                        </View>

                        <View style={styles.fieldGroup}>
                            <Text style={styles.fieldLabel}>{'Schedule (UTC)'}</Text>
                            <View style={styles.chipRow}>
                                {PRESET_TABS.map((tab) => {
                                    const active = formState.preset.kind === tab.kind;
                                    return (
                                        <Pressable
                                            key={tab.kind}
                                            onPress={() => setFormState((prev) => {
                                                if (!prev) {
                                                    return prev;
                                                }
                                                const nextPreset: SchedulePresetValue = {...prev.preset, kind: tab.kind};
                                                if (tab.kind === 'custom' && prev.preset.kind !== 'custom') {
                                                    const t = presetToScheduleTiming(prev.preset);
                                                    if (t.cron_expr) {
                                                        nextPreset.customCron = t.cron_expr;
                                                    }
                                                }
                                                return {...prev, preset: nextPreset, timingModified: true};
                                            })}
                                            style={[styles.chip, active && styles.chipActive]}
                                            testID={`agent_schedules.form.preset.${tab.kind}`}
                                        >
                                            <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                                {tab.label}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>

                            {(formState.preset.kind === 'daily' || formState.preset.kind === 'weekdays' || formState.preset.kind === 'weekly') && (
                                <>
                                    <TextInput
                                        style={styles.input}
                                        value={formState.timeInput}
                                        onChangeText={(val) => {
                                            const parsed = parseTimeHHMM(val);
                                            setFormState((prev) => {
                                                if (!prev) {
                                                    return prev;
                                                }
                                                return {
                                                    ...prev,
                                                    timeInput: val,
                                                    timingModified: true,
                                                    preset: parsed ? {...prev.preset, hour: parsed.hour, minute: parsed.minute} : prev.preset,
                                                };
                                            });
                                        }}
                                        placeholder='09:00'
                                        placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.45)}
                                        testID='agent_schedules.form.time'
                                    />
                                    {!timeValidation.valid && Boolean(timeValidation.error) && (
                                        <Text
                                            style={styles.alertErrorText}
                                            testID='agent_schedules.form.time_error'
                                        >
                                            {timeValidation.error}
                                        </Text>
                                    )}
                                </>
                            )}

                            {formState.preset.kind === 'weekly' && (
                                <View style={styles.chipRow}>
                                    {WEEKDAY_NAMES.map((name, idx) => {
                                        const active = formState.preset.weekday === idx;
                                        return (
                                            <Pressable
                                                key={name}
                                                onPress={() => setFormState((prev) => (prev ? {
                                                    ...prev,
                                                    timingModified: true,
                                                    preset: {...prev.preset, weekday: idx as ScheduleWeekday},
                                                } : prev))}
                                                style={[styles.chip, active && styles.chipActive]}
                                            >
                                                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                                    {name.slice(0, 3)}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            )}

                            {formState.preset.kind === 'interval' && (
                                <View style={styles.chipRow}>
                                    {INTERVAL_PRESET_OPTIONS.map((opt) => {
                                        const active = formState.preset.intervalSeconds === opt.seconds;
                                        return (
                                            <Pressable
                                                key={opt.seconds}
                                                onPress={() => setFormState((prev) => (prev ? {
                                                    ...prev,
                                                    timingModified: true,
                                                    preset: {...prev.preset, intervalSeconds: opt.seconds},
                                                } : prev))}
                                                style={[styles.chip, active && styles.chipActive]}
                                            >
                                                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                                    {opt.label}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            )}

                            {formState.preset.kind === 'custom' && (
                                <>
                                    <TextInput
                                        style={styles.input}
                                        value={formState.preset.customCron}
                                        onChangeText={(customCron) => setFormState((prev) => (prev ? {
                                            ...prev,
                                            timingModified: true,
                                            preset: {...prev.preset, customCron},
                                        } : prev))}
                                        placeholder='0 9 * * 1-5'
                                        autoCapitalize='none'
                                        autoCorrect={false}
                                        placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.45)}
                                        testID='agent_schedules.form.cron'
                                    />
                                    {!cronValidation.valid && Boolean(cronValidation.error) && (
                                        <Text
                                            style={styles.alertErrorText}
                                            testID='agent_schedules.form.cron_error'
                                        >
                                            {cronValidation.error}
                                        </Text>
                                    )}
                                </>
                            )}

                            {Boolean(previewCadence) && (
                                <View
                                    style={styles.previewPill}
                                    testID='agent_schedules.form.preview'
                                >
                                    <CompassIcon
                                        name='clock-outline'
                                        size={15}
                                        color={theme.buttonBg}
                                    />
                                    <Text style={styles.previewText}>{previewCadence}</Text>
                                </View>
                            )}
                        </View>

                        <View style={styles.fieldGroup}>
                            <Text style={styles.fieldLabel}>{'Provider'}</Text>
                            <View style={styles.chipRow}>
                                <Pressable
                                    onPress={() => setFormState((prev) => (prev ? {...prev, driver: '', providerInstanceId: '', model: ''} : prev))}
                                    style={[styles.chip, formState.driver === '' && styles.chipActive]}
                                >
                                    <Text style={[styles.chipText, formState.driver === '' && styles.chipTextActive]}>
                                        {'Workspace default'}
                                    </Text>
                                </Pressable>
                                {eligibleProviders.map((prov) => {
                                    const active = formState.providerInstanceId ?
                                        formState.providerInstanceId === prov.id :
                                        formState.driver === prov.driver_kind;
                                    const hasMultipleForDriver = eligibleProviders.filter((p) => p.driver_kind === prov.driver_kind).length > 1;
                                    const chipTestID = hasMultipleForDriver ?
                                        `agent_schedules.form.driver.${prov.driver_kind}.${prov.instance_key || prov.id}` :
                                        `agent_schedules.form.driver.${prov.driver_kind}`;
                                    return (
                                        <Pressable
                                            key={prov.id}
                                            onPress={() => {
                                                const defaultModel = prov.models.find((m) => m.is_default)?.id || prov.models[0]?.id || '';
                                                setFormState((prev) => (prev ? {
                                                    ...prev,
                                                    driver: prov.driver_kind,
                                                    providerInstanceId: prov.id,
                                                    model: defaultModel,
                                                } : prev));
                                            }}
                                            style={[styles.chip, active && styles.chipActive]}
                                            testID={chipTestID}
                                        >
                                            <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                                {prov.display_name || getDriverLabel(prov.driver_kind)}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>
                        </View>

                        {selectedProvider && selectedProvider.models.length > 0 && (
                            <View style={styles.fieldGroup}>
                                <Text style={styles.fieldLabel}>{'Model'}</Text>
                                <View style={styles.chipRow}>
                                    {selectedProvider.models.map((m) => {
                                        const active = formState.model === m.id;
                                        return (
                                            <Pressable
                                                key={m.id}
                                                onPress={() => setFormState((prev) => (prev ? {...prev, model: m.id} : prev))}
                                                style={[styles.chip, active && styles.chipActive]}
                                            >
                                                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                                    {m.display_name || m.id}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            </View>
                        )}

                        <View style={styles.fieldGroup}>
                            <Text style={styles.fieldLabel}>{'Execution mode'}</Text>
                            <View
                                style={styles.chipRow}
                                accessibilityRole='radiogroup'
                                accessibilityLabel='Execution mode'
                            >
                                <Pressable
                                    accessibilityRole='radio'
                                    accessibilityState={{checked: formState.runtimeMode === 'approval-required'}}
                                    onPress={() => setFormState((prev) => (prev ? {
                                        ...prev,
                                        runtimeMode: 'approval-required',
                                        runtimeModeModified: true,
                                    } : prev))}
                                    style={[styles.chip, formState.runtimeMode === 'approval-required' && styles.chipActive]}
                                    testID='agent_schedules.form.mode.ask'
                                >
                                    <Text style={[styles.chipText, formState.runtimeMode === 'approval-required' && styles.chipTextActive]}>
                                        {'Ask first'}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    accessibilityRole='radio'
                                    accessibilityState={{checked: formState.runtimeMode === 'full-access'}}
                                    onPress={() => setFormState((prev) => (prev ? {
                                        ...prev,
                                        runtimeMode: 'full-access',
                                        runtimeModeModified: true,
                                    } : prev))}
                                    style={[styles.chip, formState.runtimeMode === 'full-access' && styles.chipActive]}
                                    testID='agent_schedules.form.mode.auto'
                                >
                                    <Text style={[styles.chipText, formState.runtimeMode === 'full-access' && styles.chipTextActive]}>
                                        {'Autonomous'}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>

                        <View style={styles.actionsRow}>
                            <Pressable
                                disabled={saving || !formState.prompt.trim() || !cronValidation.valid || !timeValidation.valid}
                                onPress={handleSaveForm}
                                style={[
                                    styles.primaryBtn,
                                    (saving || !formState.prompt.trim() || !cronValidation.valid || !timeValidation.valid) && styles.disabled,
                                ]}
                                testID='agent_schedules.form.submit'
                            >
                                <Text style={styles.primaryBtnText}>
                                    {submitBtnLabel}
                                </Text>
                            </Pressable>
                            <Pressable
                                disabled={saving}
                                onPress={() => setFormState(null)}
                                style={styles.secondaryBtn}
                                testID='agent_schedules.form.cancel'
                            >
                                <Text style={styles.secondaryBtnText}>{'Cancel'}</Text>
                            </Pressable>
                        </View>
                    </ScrollView>
                )}
                {!showLoadingSpinner && !formState && (
                    <ScrollView
                        contentContainerStyle={[styles.scrollContent, {paddingBottom: insets.bottom + 24}]}
                        refreshControl={
                            <RefreshControl
                                refreshing={refreshing}
                                onRefresh={handleRefresh}
                                tintColor={theme.buttonBg}
                            />
                        }
                        testID='agent_schedules.list'
                    >
                        {Boolean(harnessState.schedulesError || actionError) && (
                            <View
                                style={styles.alertError}
                                testID='agent_schedules.error_alert'
                            >
                                <Text style={styles.alertErrorText}>{actionError || harnessState.schedulesError}</Text>
                            </View>
                        )}
                        {Boolean(notice) && (
                            <View
                                style={styles.alertNotice}
                                testID='agent_schedules.notice_alert'
                            >
                                <Text style={styles.alertNoticeText}>{notice}</Text>
                            </View>
                        )}

                        {schedules.length === 0 ? (
                            <View
                                style={styles.emptyBox}
                                testID='agent_schedules.empty'
                            >
                                <CompassIcon
                                    name='clock-outline'
                                    size={32}
                                    color={theme.buttonBg}
                                />
                                <FormattedText
                                    id='agents.schedules.empty_title'
                                    defaultMessage='No schedules yet'
                                    style={styles.emptyTitle}
                                />
                                <FormattedText
                                    id='agents.schedules.empty_desc'
                                    defaultMessage='Start with a template below or create your own recurring agent task.'
                                    style={styles.emptyDesc}
                                />
                                {STARTER_TEMPLATES.map((tpl) => (
                                    <Pressable
                                        key={tpl.id}
                                        onPress={() => openTemplate(tpl)}
                                        style={({pressed}) => [styles.templateCard, pressed && {opacity: 0.78}]}
                                        testID={`agent_schedules.template.${tpl.id}`}
                                    >
                                        <Text style={styles.templateTitle}>{tpl.title}</Text>
                                        <Text style={styles.templateSub}>{tpl.subtitle}</Text>
                                    </Pressable>
                                ))}
                            </View>
                        ) : (
                            schedules.map((schedule) => {
                                const hasError = schedule.enabled && Boolean(schedule.last_error?.trim());
                                let statusLabel = 'Active';
                                if (!schedule.enabled) {
                                    statusLabel = 'Paused';
                                } else if (hasError) {
                                    statusLabel = 'Needs attention';
                                }
                                const isBusy = Boolean(busyIds[schedule.id]);
                                const nextRunLabel = schedule.enabled && schedule.next_run_at > 0 ?formatScheduleTimestamp(schedule.next_run_at, {locale: intl.locale}) :'Paused';
                                const lastRunText = schedule.last_run_at > 0 ?formatScheduleTimestamp(schedule.last_run_at, {locale: intl.locale}) :'Open latest run';
                                const scheduleProvider = schedule.provider_instance_id ?
                                    harnessState.providers.find((p) => p.id === schedule.provider_instance_id) :
                                    undefined;
                                const providerDisplayLabel = scheduleProvider?.display_name || getDriverLabel(schedule.driver);

                                return (
                                    <View
                                        key={schedule.id}
                                        style={[
                                            styles.card,
                                            !schedule.enabled && styles.cardPaused,
                                            hasError && styles.cardError,
                                        ]}
                                        testID={`agent_schedules.card.${schedule.id}`}
                                    >
                                        <View style={styles.cardHeader}>
                                            <Text
                                                style={styles.cardTitle}
                                                numberOfLines={2}
                                            >
                                                {schedule.title || 'Untitled schedule'}
                                            </Text>
                                            <View
                                                style={[
                                                    styles.statusBadge,
                                                    !schedule.enabled && styles.statusBadgePaused,
                                                    hasError && styles.statusBadgeError,
                                                ]}
                                                testID={`agent_schedules.status.${schedule.id}`}
                                            >
                                                <Text style={styles.statusBadgeText}>{statusLabel}</Text>
                                            </View>
                                        </View>

                                        <Text style={styles.metaLine}>
                                            <Text style={styles.cadenceBold}>{formatScheduleHuman(schedule)}</Text>
                                            {schedule.driver ? ` · ${providerDisplayLabel}${schedule.model ? ` / ${schedule.model}` : ''}` : ''}
                                            {` · ${getFriendlyModeLabel(schedule.runtime_mode)}`}
                                        </Text>

                                        <Text
                                            style={styles.promptPreview}
                                            numberOfLines={3}
                                        >
                                            {schedule.prompt}
                                        </Text>

                                        <View style={styles.timestampsBox}>
                                            <Text style={styles.timestampText}>
                                                {`Next run: ${nextRunLabel}`}
                                            </Text>
                                            {schedule.last_run_at > 0 || schedule.last_run_id ? (
                                                <View style={styles.runLinkRow}>
                                                    <Text style={styles.timestampText}>{'Last run:'}</Text>
                                                    {schedule.last_run_id ? (
                                                        <Pressable
                                                            disabled={isBusy}
                                                            onPress={() => handleOpenLastRun(schedule)}
                                                            accessibilityRole='link'
                                                            accessibilityLabel={`Open latest run thread for ${schedule.title || 'Untitled schedule'}, ${lastRunText}`}
                                                            style={({pressed}) => [styles.runLinkBtn, pressed && {opacity: 0.7}]}
                                                            testID={`agent_schedules.last_run_link.${schedule.id}`}
                                                        >
                                                            <Text style={styles.runLinkText}>{lastRunText}</Text>
                                                            <CompassIcon
                                                                name='open-in-new'
                                                                size={13}
                                                                color={theme.linkColor}
                                                            />
                                                        </Pressable>
                                                    ) : (
                                                        <Text style={styles.timestampText}>{lastRunText}</Text>
                                                    )}
                                                </View>
                                            ) : (
                                                <Text style={styles.timestampText}>{'No runs yet'}</Text>
                                            )}
                                        </View>

                                        {Boolean(schedule.last_error?.trim()) && (
                                            <View
                                                style={styles.errorBanner}
                                                testID={`agent_schedules.last_error.${schedule.id}`}
                                            >
                                                <Text style={styles.errorBannerText}>{schedule.last_error}</Text>
                                            </View>
                                        )}

                                        {confirmDeleteId === schedule.id ? (
                                            <View
                                                style={styles.confirmBox}
                                                testID={`agent_schedules.confirm_delete.${schedule.id}`}
                                            >
                                                <Text style={styles.confirmText}>{'Delete this schedule?'}</Text>
                                                <View style={styles.actionsRow}>
                                                    <Pressable
                                                        disabled={isBusy}
                                                        onPress={() => handleConfirmDelete(schedule.id)}
                                                        style={[styles.actionBtn, styles.dangerBtn]}
                                                        testID={`agent_schedules.confirm_delete_yes.${schedule.id}`}
                                                    >
                                                        <Text style={styles.dangerBtnText}>{'Delete'}</Text>
                                                    </Pressable>
                                                    <Pressable
                                                        disabled={isBusy}
                                                        onPress={() => setConfirmDeleteId(null)}
                                                        style={styles.actionBtn}
                                                        testID={`agent_schedules.confirm_delete_cancel.${schedule.id}`}
                                                    >
                                                        <Text style={styles.actionBtnText}>{'Cancel'}</Text>
                                                    </Pressable>
                                                </View>
                                            </View>
                                        ) : (
                                            <View style={styles.actionsRow}>
                                                <Pressable
                                                    disabled={isBusy}
                                                    onPress={() => handleRunNow(schedule)}
                                                    style={[styles.actionBtn, isBusy && styles.disabled]}
                                                    testID={`agent_schedules.run.${schedule.id}`}
                                                >
                                                    <CompassIcon
                                                        name='play-outline'
                                                        size={14}
                                                        color={theme.buttonBg}
                                                    />
                                                    <Text style={styles.actionBtnText}>{'Run now'}</Text>
                                                </Pressable>
                                                <Pressable
                                                    disabled={isBusy}
                                                    onPress={() => handleToggleEnabled(schedule)}
                                                    style={[styles.actionBtn, isBusy && styles.disabled]}
                                                    testID={`agent_schedules.toggle.${schedule.id}`}
                                                >
                                                    <CompassIcon
                                                        name={schedule.enabled ? 'pause' : 'play'}
                                                        size={14}
                                                        color={theme.buttonBg}
                                                    />
                                                    <Text style={styles.actionBtnText}>
                                                        {schedule.enabled ? 'Pause' : 'Resume'}
                                                    </Text>
                                                </Pressable>
                                                <Pressable
                                                    disabled={isBusy}
                                                    onPress={() => {
                                                        setActionError(null);
                                                        setNotice(null);
                                                        setFormState(createEditForm(schedule));
                                                    }}
                                                    style={[styles.actionBtn, isBusy && styles.disabled]}
                                                    testID={`agent_schedules.edit.${schedule.id}`}
                                                >
                                                    <CompassIcon
                                                        name='pencil-outline'
                                                        size={14}
                                                        color={theme.buttonBg}
                                                    />
                                                    <Text style={styles.actionBtnText}>{'Edit'}</Text>
                                                </Pressable>
                                                <Pressable
                                                    disabled={isBusy}
                                                    onPress={() => setConfirmDeleteId(schedule.id)}
                                                    style={[styles.actionBtn, styles.dangerBtn, isBusy && styles.disabled]}
                                                    testID={`agent_schedules.delete.${schedule.id}`}
                                                >
                                                    <CompassIcon
                                                        name='trash-can-outline'
                                                        size={14}
                                                        color={theme.errorTextColor}
                                                    />
                                                    <Text style={styles.dangerBtnText}>{'Delete'}</Text>
                                                </Pressable>
                                            </View>
                                        )}
                                    </View>
                                );
                            })
                        )}
                    </ScrollView>
                )}
            </View>
        </View>
    );
};

export default AgentSchedulesScreen;
