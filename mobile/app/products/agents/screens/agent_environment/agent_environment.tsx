// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useLocalSearchParams} from 'expo-router';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {type IntlShape, useIntl} from 'react-intl';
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

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {
    archiveHarnessThread,
    createHarnessThread,
    deleteHarnessEnvironment,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessSecretKeys,
    fetchHarnessThreads,
    probeHarnessProviders,
    recreateHarnessEnvironment,
    suspendHarnessEnvironment,
    syncHarnessSecrets,
    unarchiveHarnessThread,
    wakeHarnessEnvironment,
} from '@agents/actions/remote/harness';
import AgentProviderIcon from '@agents/components/agent_provider_icon';
import {TOUCH_TARGET_SIZE} from '@agents/constants';
import {filterEligibleProviders} from '@agents/provider_eligibility';
import {consumePendingAgentEnvironmentTab, type AgentEnvironmentTab} from '@agents/screens/navigation';
import {useHarnessState} from '@agents/store/harness_store';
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

import type {
    AgentDriverKind,
    AgentEnvironmentStatus,
    AgentThread,
    ProviderUsageLimitsSnapshot,
    ProviderUsageWindow,
} from '@agents/types';

type Props = {
    isHarnessEnabled: boolean;
};

type TabKey = AgentEnvironmentTab;

const VALID_TABS = new Set<TabKey>(['environment', 'secrets', 'providers', 'threads']);
const SECRET_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

function useSafeInitialTabParam(): TabKey | null {
    try {
        const params = useLocalSearchParams<{tab?: string | string[]}>();
        const raw = Array.isArray(params?.tab) ? params.tab[0] : params?.tab;
        if (raw && VALID_TABS.has(raw as TabKey)) {
            return raw as TabKey;
        }
    } catch {
        // Ignore when rendered outside Expo Router in unit tests.
    }
    return null;
}

function formatDriverLabel(driverKind?: string): string {
    switch ((driverKind || '').toLowerCase()) {
        case 'codex':
            return 'Codex';
        case 'claude':
            return 'Claude';
        case 'opencode':
            return 'OpenCode';
        case 'antigravity':
            return 'Antigravity';
        case 'acp':
            return 'ACP';
        default:
            return driverKind || 'Agent';
    }
}

function formatTimestamp(ms: number | undefined): string {
    if (!ms || ms <= 0) {
        return '—';
    }
    try {
        return new Date(ms).toLocaleString();
    } catch {
        return String(ms);
    }
}

function getStatusBadgeLabel(status: AgentEnvironmentStatus): string {
    if (status === 'ready') {
        return 'running';
    }
    return status;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function getUsageWindowRemainingPercent(win: ProviderUsageWindow): number {
    if (typeof win.remaining_percent === 'number' && Number.isFinite(win.remaining_percent)) {
        return Math.round(Math.max(0, Math.min(100, win.remaining_percent)));
    }
    const used = typeof win.used_percent === 'number' && Number.isFinite(win.used_percent) ? win.used_percent : 0;
    return Math.round(100 - Math.max(0, Math.min(100, used)));
}

function formatUsageDuration(ms: number, intl: IntlShape): string {
    const remaining = Math.max(0, ms);
    const days = Math.floor(remaining / DAY_MS);
    const hours = Math.floor((remaining % DAY_MS) / HOUR_MS);
    const minutes = Math.floor((remaining % HOUR_MS) / MINUTE_MS);
    if (days > 0) {
        return intl.formatMessage(
            {
                id: 'agents.harness.providers.usage_limits.duration_days_hours',
                defaultMessage: '{days}d {hours}h',
            },
            {days, hours},
        );
    }
    if (hours > 0) {
        return intl.formatMessage(
            {
                id: 'agents.harness.providers.usage_limits.duration_hours_minutes',
                defaultMessage: '{hours}h {minutes}m',
            },
            {hours, minutes},
        );
    }
    return intl.formatMessage(
        {
            id: 'agents.harness.providers.usage_limits.duration_minutes',
            defaultMessage: '{minutes}m',
        },
        {minutes: remaining > 0 ? Math.max(1, minutes) : 0},
    );
}

function groupUsageWindowsByFamily(windows: ProviderUsageWindow[]): Array<{family: string | null; windows: ProviderUsageWindow[]}> {
    const distinct = new Set(
        windows.map((w) => w.model_family?.trim()).filter((f): f is string => Boolean(f)),
    );
    if (distinct.size <= 1) {
        return [{family: null, windows}];
    }
    const groups: Array<{family: string | null; windows: ProviderUsageWindow[]}> = [];
    const byFamily = new Map<string, {family: string | null; windows: ProviderUsageWindow[]}>();
    for (const win of windows) {
        const family = win.model_family?.trim() || '';
        let group = byFamily.get(family);
        if (!group) {
            group = {family: family || null, windows: []};
            byFamily.set(family, group);
            groups.push(group);
        }
        group.windows.push(win);
    }
    return groups;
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
        height: 52,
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
    mainContent: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
        overflow: 'hidden',
    },
    tabsRow: {
        flexDirection: 'row',
        borderBottomWidth: 1,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.12),
        backgroundColor: theme.centerChannelBg,
    },
    tabButton: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 12,
        borderBottomWidth: 2,
        borderBottomColor: 'transparent',
    },
    tabButtonActive: {
        borderBottomColor: theme.buttonBg,
    },
    tabText: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 75, 'SemiBold'),
    },
    tabTextActive: {
        color: theme.buttonBg,
    },
    scrollContent: {
        padding: 16,
        gap: 12,
    },
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: theme.centerChannelBg,
    },
    alertError: {
        padding: 12,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.errorTextColor, 0.12),
        borderLeftWidth: 3,
        borderLeftColor: theme.errorTextColor,
    },
    alertErrorText: {
        color: theme.errorTextColor,
        ...typography('Body', 75),
    },
    alertSuccess: {
        padding: 12,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.12),
        borderLeftWidth: 3,
        borderLeftColor: theme.onlineIndicator,
    },
    alertSuccessText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75),
    },
    alertInfo: {
        padding: 12,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.buttonBg, 0.08),
        borderLeftWidth: 3,
        borderLeftColor: theme.buttonBg,
    },
    alertInfoText: {
        color: theme.centerChannelColor,
        ...typography('Body', 100),
    },
    card: {
        padding: 14,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 10,
    },
    cardHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    cardTitle: {
        color: theme.centerChannelColor,
        ...typography('Heading', 200),
    },
    providerTitle: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 1,
        gap: 6,
    },
    providerName: {
        flexShrink: 1,
    },
    cardSub: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 75),
    },
    statusBadge: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 12,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.12),
    },
    statusBadgeReady: {
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.18),
    },
    statusBadgeWarning: {
        backgroundColor: changeOpacity(theme.awayIndicator, 0.18),
    },
    statusBadgeError: {
        backgroundColor: changeOpacity(theme.dndIndicator, 0.18),
    },
    statusBadgeText: {
        color: theme.centerChannelColor,
        textTransform: 'capitalize',
        ...typography('Body', 50, 'SemiBold'),
    },
    metaRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        paddingVertical: 4,
        borderTopWidth: 1,
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    metaLabel: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 75),
    },
    metaValue: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    actionsGrid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
    },
    primaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: theme.buttonBg,
        borderRadius: 6,
        paddingHorizontal: 14,
        paddingVertical: 10,
        minHeight: TOUCH_TARGET_SIZE - 4,
    },
    primaryButtonText: {
        color: theme.buttonColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    secondaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderRadius: 6,
        paddingHorizontal: 14,
        paddingVertical: 10,
        minHeight: TOUCH_TARGET_SIZE - 4,
    },
    secondaryButtonText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    dangerButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: changeOpacity(theme.dndIndicator, 0.14),
        borderRadius: 6,
        paddingHorizontal: 14,
        paddingVertical: 10,
        minHeight: TOUCH_TARGET_SIZE - 4,
    },
    dangerButtonText: {
        color: theme.dndIndicator,
        ...typography('Body', 75, 'SemiBold'),
    },
    buttonDisabled: {
        opacity: 0.45,
    },
    confirmBox: {
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: changeOpacity(theme.dndIndicator, 0.4),
        backgroundColor: changeOpacity(theme.dndIndicator, 0.06),
        gap: 10,
    },
    confirmText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75),
    },
    hintText: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...typography('Body', 75),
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
    secretRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: 12,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.12),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
    },
    secretKeyText: {
        color: theme.centerChannelColor,
        fontFamily: 'monospace',
        ...typography('Body', 100, 'SemiBold'),
    },
    sectionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    sectionTitle: {
        color: theme.centerChannelColor,
        ...typography('Heading', 200),
    },
    chipWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    chip: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    chipSelected: {
        backgroundColor: changeOpacity(theme.buttonBg, 0.16),
        borderWidth: 1,
        borderColor: theme.buttonBg,
    },
    chipText: {
        color: theme.centerChannelColor,
        ...typography('Body', 50, 'SemiBold'),
    },
    chipTextSelected: {
        color: theme.buttonBg,
    },
    filterRow: {
        flexDirection: 'row',
        gap: 8,
    },
    filterPill: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 14,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    filterPillActive: {
        backgroundColor: theme.buttonBg,
    },
    filterPillText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    filterPillTextActive: {
        color: theme.buttonColor,
    },
    threadCard: {
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.12),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 6,
    },
    threadFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 4,
    },
    emptyContainer: {
        padding: 24,
        alignItems: 'center',
        gap: 10,
    },
    emptyText: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        textAlign: 'center',
        ...typography('Body', 100),
    },
    usageSection: {
        borderTopWidth: 1,
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.08),
        paddingTop: 8,
        gap: 8,
    },
    usageHeading: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 50, 'SemiBold'),
    },
    usageGroup: {
        gap: 6,
    },
    usageFamilyLabel: {
        color: changeOpacity(theme.centerChannelColor, 0.56),
        textTransform: 'uppercase',
        ...typography('Body', 25, 'SemiBold'),
    },
    usageRow: {
        gap: 4,
    },
    usageRowHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    usageLabel: {
        color: changeOpacity(theme.centerChannelColor, 0.78),
        flexShrink: 1,
        ...typography('Body', 75),
    },
    usagePercent: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    usageBarTrack: {
        height: 6,
        borderRadius: 999,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.12),
        overflow: 'hidden',
    },
    usageBarFill: {
        height: 6,
        borderRadius: 999,
        backgroundColor: theme.buttonBg,
    },
    usageBarFillWarning: {
        backgroundColor: theme.awayIndicator,
    },
    usageBarFillExhausted: {
        backgroundColor: theme.dndIndicator,
    },
    usageResetText: {
        color: changeOpacity(theme.centerChannelColor, 0.6),
        ...typography('Body', 50),
    },
    usageNoticeText: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...typography('Body', 75),
    },
}));

const AgentEnvironmentScreen = ({isHarnessEnabled}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const insets = useSafeAreaInsets();
    const styles = getStyleSheet(theme);

    const {environment, providers, secretKeys, secretsSupported, threadsById} = useHarnessState(serverUrl);
    const initialTabParam = useSafeInitialTabParam();

    const [activeTab, setActiveTab] = useState<TabKey>(() => {
        const pendingTab = consumePendingAgentEnvironmentTab();
        return initialTabParam || pendingTab || 'environment';
    });
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [confirmAction, setConfirmAction] = useState<'recreate' | 'delete' | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [statusMessage, setStatusMessage] = useState<string | null>(null);

    // Secrets write-only form state
    const [newSecretKey, setNewSecretKey] = useState('');
    const [newSecretValue, setNewSecretValue] = useState('');

    // Threads state
    const [showArchived, setShowArchived] = useState(false);
    const [newThreadTitle, setNewThreadTitle] = useState('');
    const [newThreadPrompt, setNewThreadPrompt] = useState('');
    const [newThreadCwd, setNewThreadCwd] = useState('');
    const [newThreadDriver, setNewThreadDriver] = useState<AgentDriverKind | ''>('');

    const exit = useCallback(() => {
        navigateBack();
    }, []);

    useAndroidHardwareBackHandler(Screens.AGENT_ENVIRONMENT, exit);

    const loadAll = useCallback(async (isRefresh = false) => {
        if (!isHarnessEnabled) {
            setLoading(false);
            return;
        }
        if (isRefresh) {
            setRefreshing(true);
        } else {
            setLoading(true);
        }
        setErrorMessage(null);

        const [envRes] = await Promise.all([
            fetchHarnessEnvironment(serverUrl),
            fetchHarnessProviders(serverUrl),
            fetchHarnessSecretKeys(serverUrl),
            fetchHarnessThreads(serverUrl, false),
            fetchHarnessThreads(serverUrl, true),
        ]);

        if (envRes.error) {
            setErrorMessage(envRes.error || intl.formatMessage({
                id: 'agents.harness.env.load_error',
                defaultMessage: 'Failed to load agent environment.',
            }));
        }

        setLoading(false);
        setRefreshing(false);
    }, [isHarnessEnabled, serverUrl, intl]);

    useEffect(() => {
        loadAll(false);
    }, [loadAll]);

    const runAction = useCallback(async (
        name: string,
        fn: () => Promise<{error?: string}>,
        successMsg?: string,
    ): Promise<boolean> => {
        setBusyAction(name);
        setErrorMessage(null);
        setStatusMessage(null);
        setConfirmAction(null);
        const res = await fn();
        setBusyAction(null);
        if (res.error) {
            setErrorMessage(res.error || intl.formatMessage({
                id: 'agents.harness.env.action_error',
                defaultMessage: 'Operation failed. Please try again.',
            }));
            return false;
        }
        if (successMsg) {
            setStatusMessage(successMsg);
        }
        return true;
    }, [intl]);

    const handleWake = useCallback(() => {
        runAction(
            'wake',
            () => wakeHarnessEnvironment(serverUrl),
            intl.formatMessage({id: 'agents.harness.env.waking', defaultMessage: 'Environment wake requested.'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleSuspend = useCallback(() => {
        runAction(
            'suspend',
            () => suspendHarnessEnvironment(serverUrl, false),
            intl.formatMessage({id: 'agents.harness.env.suspended', defaultMessage: 'Environment suspended.'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleRecreate = useCallback(async () => {
        const ok = await runAction(
            'recreate',
            () => recreateHarnessEnvironment(serverUrl),
            intl.formatMessage({id: 'agents.harness.env.recreated', defaultMessage: 'Environment recreated.'}),
        );
        if (ok) {
            fetchHarnessProviders(serverUrl);
            fetchHarnessSecretKeys(serverUrl);
        }
    }, [runAction, serverUrl, intl]);

    const handleDelete = useCallback(() => {
        runAction(
            'delete',
            () => deleteHarnessEnvironment(serverUrl),
            intl.formatMessage({id: 'agents.harness.env.deleted', defaultMessage: 'Environment deleted.'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleSaveSecret = useCallback(async () => {
        const key = newSecretKey.trim().toUpperCase();
        if (!SECRET_KEY_RE.test(key)) {
            setErrorMessage(intl.formatMessage({
                id: 'agents.harness.secrets.invalid_key',
                defaultMessage: 'Secret key must use uppercase letters, numbers, and underscores (e.g. OPENAI_API_KEY).',
            }));
            return;
        }
        if (!newSecretValue) {
            setErrorMessage(intl.formatMessage({
                id: 'agents.harness.secrets.empty_value',
                defaultMessage: 'Secret value cannot be empty.',
            }));
            return;
        }
        const ok = await runAction(
            'secret-save',
            () => syncHarnessSecrets(serverUrl, {[key]: newSecretValue}, []),
            intl.formatMessage({id: 'agents.harness.secrets.saved', defaultMessage: 'Secret saved.'}),
        );
        if (ok) {
            setNewSecretKey('');
            setNewSecretValue('');
        }
    }, [newSecretKey, newSecretValue, runAction, serverUrl, intl]);

    const handleDeleteSecret = useCallback((key: string) => {
        runAction(
            `secret-del-${key}`,
            () => syncHarnessSecrets(serverUrl, {}, [key]),
            intl.formatMessage({id: 'agents.harness.secrets.deleted', defaultMessage: 'Secret removed.'}),
        );
    }, [runAction, serverUrl, intl]);

    const probeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        return () => {
            if (probeTimerRef.current) {
                clearTimeout(probeTimerRef.current);
            }
        };
    }, []);

    const handleProbeProviders = useCallback(async () => {
        const ok = await runAction(
            'probe',
            () => probeHarnessProviders(serverUrl),
            intl.formatMessage({id: 'agents.harness.providers.probe_requested', defaultMessage: 'Provider re-probe requested.'}),
        );
        if (ok) {
            if (probeTimerRef.current) {
                clearTimeout(probeTimerRef.current);
            }
            probeTimerRef.current = setTimeout(() => {
                probeTimerRef.current = null;
                fetchHarnessProviders(serverUrl);
            }, 3500);
        }
    }, [runAction, serverUrl, intl]);

    const eligibleProviders = useMemo(() => filterEligibleProviders(providers), [providers]);

    const effectiveNewThreadDriver = useMemo(() => {
        if (newThreadDriver && eligibleProviders.some((p) => p.driver_kind === newThreadDriver)) {
            return newThreadDriver;
        }
        return eligibleProviders[0]?.driver_kind || '';
    }, [eligibleProviders, newThreadDriver]);

    const handleCreateThread = useCallback(async () => {
        if (!effectiveNewThreadDriver) {
            return;
        }
        const title = newThreadTitle.trim();
        const prompt = newThreadPrompt.trim();
        const cwd = newThreadCwd.trim();
        setBusyAction('thread-create');
        setErrorMessage(null);
        setStatusMessage(null);
        const res = await createHarnessThread(serverUrl, {
            ...(title ? {title} : {}),
            ...(effectiveNewThreadDriver ? {driver_kind: effectiveNewThreadDriver} : {}),
            ...(cwd ? {cwd} : {}),
            ...(prompt ? {initial_prompt: prompt} : {}),
        });
        setBusyAction(null);
        if (res.error) {
            setErrorMessage(res.error);
            return;
        }
        setNewThreadTitle('');
        setNewThreadPrompt('');
        setNewThreadCwd('');
        setShowArchived(false);
        setStatusMessage(intl.formatMessage({
            id: 'agents.harness.threads.created',
            defaultMessage: 'Agent thread created.',
        }));
    }, [newThreadTitle, newThreadPrompt, newThreadCwd, effectiveNewThreadDriver, serverUrl, intl]);

    const handleToggleArchiveThread = useCallback((thread: AgentThread) => {
        if (thread.archived_at > 0) {
            runAction(
                `thread-unarchive-${thread.id}`,
                () => unarchiveHarnessThread(serverUrl, thread.id),
                intl.formatMessage({id: 'agents.harness.threads.unarchived', defaultMessage: 'Thread restored.'}),
            );
        } else {
            runAction(
                `thread-archive-${thread.id}`,
                () => archiveHarnessThread(serverUrl, thread.id),
                intl.formatMessage({id: 'agents.harness.threads.archived', defaultMessage: 'Thread archived.'}),
            );
        }
    }, [runAction, serverUrl, intl]);

    const handleOpenThread = useCallback((thread: AgentThread) => {
        if (thread.root_post_id) {
            fetchAndSwitchToThread(serverUrl, thread.root_post_id, false);
        }
    }, [serverUrl]);

    const filteredThreads = useMemo(() => {
        return Object.values(threadsById).
            filter((t) => (showArchived ? t.archived_at > 0 : t.archived_at === 0)).
            sort((a, b) => b.update_at - a.update_at);
    }, [threadsById, showArchived]);

    const renderStatusBadgeStyle = (status: AgentEnvironmentStatus) => [
        styles.statusBadge,
        status === 'ready' && styles.statusBadgeReady,
        (status === 'provisioning' || status === 'waking' || status === 'degraded') && styles.statusBadgeWarning,
        status === 'error' && styles.statusBadgeError,
    ];

    const renderProviderUsageLimits = (driverKind: AgentDriverKind, usageLimits?: ProviderUsageLimitsSnapshot) => {
        if (!usageLimits) {
            return null;
        }
        const windows = usageLimits.windows ?? [];
        if (windows.length === 0) {
            if (!usageLimits.unavailable) {
                return null;
            }
            let fallback: string;
            if (usageLimits.unavailable.reason === 'access_denied') {
                fallback = intl.formatMessage({
                    id: 'agents.harness.providers.usage_limits.access_denied',
                    defaultMessage: 'Sign in to view usage limits.',
                });
            } else if (usageLimits.unavailable.reason === 'probe_failed') {
                fallback = intl.formatMessage({
                    id: 'agents.harness.providers.usage_limits.probe_failed',
                    defaultMessage: 'Couldn’t read usage limits. Tap Re-probe to retry.',
                });
            } else {
                fallback = intl.formatMessage({
                    id: 'agents.harness.providers.usage_limits.unsupported',
                    defaultMessage: 'This account has no subscription usage limits.',
                });
            }
            return (
                <View
                    style={styles.usageSection}
                    testID={`agent_environment.provider.${driverKind}.usage_notice`}
                >
                    <FormattedText
                        id='agents.harness.providers.usage_limits.heading'
                        defaultMessage='Usage limits'
                        style={styles.usageHeading}
                    />
                    <Text style={styles.usageNoticeText}>
                        {usageLimits.unavailable.message || fallback}
                    </Text>
                </View>
            );
        }

        const nowMs = Date.now();
        const groups = groupUsageWindowsByFamily(windows);

        return (
            <View
                style={styles.usageSection}
                testID={`agent_environment.provider.${driverKind}.usage_limits`}
            >
                <FormattedText
                    id='agents.harness.providers.usage_limits.heading'
                    defaultMessage='Usage limits'
                    style={styles.usageHeading}
                />
                {groups.map((group) => (
                    <View
                        key={group.family ?? '__default__'}
                        style={styles.usageGroup}
                    >
                        {Boolean(group.family) && (
                            <Text style={styles.usageFamilyLabel}>{group.family}</Text>
                        )}
                        {group.windows.map((win) => {
                            const remaining = getUsageWindowRemainingPercent(win);
                            const resetMs = win.resets_at ? Date.parse(win.resets_at) : NaN;
                            let resetText: string | null = null;
                            if (Number.isFinite(resetMs) && resetMs > 0) {
                                const diff = resetMs - nowMs;
                                if (diff <= 0) {
                                    resetText = intl.formatMessage({
                                        id: 'agents.harness.providers.usage_limits.resets_now',
                                        defaultMessage: 'Resets now',
                                    });
                                } else if (diff < MINUTE_MS) {
                                    resetText = intl.formatMessage({
                                        id: 'agents.harness.providers.usage_limits.resets_momentarily',
                                        defaultMessage: 'Resets momentarily',
                                    });
                                } else {
                                    resetText = intl.formatMessage(
                                        {
                                            id: 'agents.harness.providers.usage_limits.resets_in',
                                            defaultMessage: 'Resets in {duration}',
                                        },
                                        {duration: formatUsageDuration(diff, intl)},
                                    );
                                }
                            }
                            const leftText = intl.formatMessage(
                                {
                                    id: 'agents.harness.providers.usage_limits.percent_left',
                                    defaultMessage: '{percent}% left',
                                },
                                {percent: remaining},
                            );
                            return (
                                <View
                                    key={win.id}
                                    style={styles.usageRow}
                                    testID={`agent_environment.provider.${driverKind}.usage_window.${win.id}`}
                                >
                                    <View style={styles.usageRowHeader}>
                                        <Text
                                            style={styles.usageLabel}
                                            numberOfLines={1}
                                        >
                                            {win.label}
                                        </Text>
                                        <Text style={styles.usagePercent}>{leftText}</Text>
                                    </View>
                                    <View style={styles.usageBarTrack}>
                                        <View
                                            style={[
                                                styles.usageBarFill,
                                                remaining <= 0 && styles.usageBarFillExhausted,
                                                remaining > 0 && remaining <= 25 && styles.usageBarFillWarning,
                                                {width: `${remaining}%`},
                                            ]}
                                        />
                                    </View>
                                    {Boolean(resetText) && (
                                        <Text style={styles.usageResetText}>{resetText}</Text>
                                    )}
                                </View>
                            );
                        })}
                    </View>
                ))}
            </View>
        );
    };

    if (!isHarnessEnabled) {
        return (
            <View
                style={styles.container}
                testID='agent_environment.disabled'
            >
                <View style={[styles.headerContainer, {paddingTop: insets.top}]}>
                    <View style={styles.headerContent}>
                        <View style={styles.headerSide}>
                            <Pressable
                                onPress={exit}
                                style={styles.headerIconButton}
                                testID='agent_environment.back_button'
                            >
                                <CompassIcon
                                    name={Platform.select({android: 'arrow-left', ios: 'arrow-back-ios'})!}
                                    size={20}
                                    color={theme.sidebarText}
                                />
                            </Pressable>
                        </View>
                        <View style={styles.headerCenter}>
                            <FormattedText
                                id='agents.harness.env.title'
                                defaultMessage='AI Agent Environment'
                                style={styles.headerTitle}
                            />
                        </View>
                        <View style={styles.headerSide}/>
                    </View>
                </View>
                <View style={styles.mainContent}>
                    <View style={styles.emptyContainer}>
                        <FormattedText
                            id='agents.harness.env.disabled'
                            defaultMessage='Native Agent Harness is not enabled on this server.'
                            style={styles.emptyText}
                        />
                    </View>
                </View>
            </View>
        );
    }

    return (
        <View
            style={styles.container}
            testID='agent_environment.screen'
        >
            <View style={[styles.headerContainer, {paddingTop: insets.top}]}>
                <View style={styles.headerContent}>
                    <View style={styles.headerSide}>
                        <Pressable
                            onPress={exit}
                            style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                            testID='agent_environment.back_button'
                        >
                            <CompassIcon
                                name={Platform.select({android: 'arrow-left', ios: 'arrow-back-ios'})!}
                                size={20}
                                color={theme.sidebarText}
                            />
                        </Pressable>
                    </View>
                    <View style={styles.headerCenter}>
                        <FormattedText
                            id='agents.harness.env.title'
                            defaultMessage='AI Agents'
                            style={styles.headerTitle}
                        />
                    </View>
                    <View style={[styles.headerSide, styles.headerSideRight]}>
                        <Pressable
                            onPress={() => loadAll(true)}
                            style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                            testID='agent_environment.refresh_button'
                        >
                            <CompassIcon
                                name='refresh'
                                size={20}
                                color={theme.sidebarText}
                            />
                        </Pressable>
                    </View>
                </View>
            </View>

            <View style={styles.mainContent}>
                <View style={styles.tabsRow}>
                    <Pressable
                        onPress={() => setActiveTab('environment')}
                        style={[styles.tabButton, activeTab === 'environment' && styles.tabButtonActive]}
                        testID='agent_environment.tab.environment'
                    >
                        <FormattedText
                            id='agents.harness.tab.environment'
                            defaultMessage='Workspace'
                            style={[styles.tabText, activeTab === 'environment' && styles.tabTextActive]}
                        />
                    </Pressable>
                    <Pressable
                        onPress={() => setActiveTab('secrets')}
                        style={[styles.tabButton, activeTab === 'secrets' && styles.tabButtonActive]}
                        testID='agent_environment.tab.secrets'
                    >
                        <FormattedText
                            id='agents.harness.tab.secrets'
                            defaultMessage='Secrets'
                            style={[styles.tabText, activeTab === 'secrets' && styles.tabTextActive]}
                        />
                    </Pressable>
                    <Pressable
                        onPress={() => setActiveTab('providers')}
                        style={[styles.tabButton, activeTab === 'providers' && styles.tabButtonActive]}
                        testID='agent_environment.tab.providers'
                    >
                        <FormattedText
                            id='agents.harness.tab.providers'
                            defaultMessage='Providers'
                            style={[styles.tabText, activeTab === 'providers' && styles.tabTextActive]}
                        />
                    </Pressable>
                    <Pressable
                        onPress={() => setActiveTab('threads')}
                        style={[styles.tabButton, activeTab === 'threads' && styles.tabButtonActive]}
                        testID='agent_environment.tab.threads'
                    >
                        <FormattedText
                            id='agents.harness.tab.threads'
                            defaultMessage='Threads'
                            style={[styles.tabText, activeTab === 'threads' && styles.tabTextActive]}
                        />
                    </Pressable>
                </View>

                {loading ? (
                    <Loading
                        containerStyle={styles.loadingContainer}
                        size='large'
                        color={theme.buttonBg}
                    />
                ) : (
                    <ScrollView
                        contentContainerStyle={[styles.scrollContent, {paddingBottom: insets.bottom + 24}]}
                        refreshControl={
                            <RefreshControl
                                refreshing={refreshing}
                                onRefresh={() => loadAll(true)}
                                colors={[theme.buttonBg]}
                                tintColor={theme.buttonBg}
                            />
                        }
                    >
                        {Boolean(errorMessage) && (
                            <View
                                style={styles.alertError}
                                testID='agent_environment.error_alert'
                            >
                                <Text style={styles.alertErrorText}>{errorMessage}</Text>
                            </View>
                        )}

                        {Boolean(statusMessage) && (
                            <View
                                style={styles.alertSuccess}
                                testID='agent_environment.status_alert'
                            >
                                <Text style={styles.alertSuccessText}>{statusMessage}</Text>
                            </View>
                        )}

                        {activeTab === 'environment' && (
                            environment ? (
                                <>
                                    <View style={styles.card}>
                                        <View style={styles.cardHeader}>
                                            <View style={{flex: 1}}>
                                                <Text style={styles.cardTitle}>
                                                    {environment.name || environment.id}
                                                </Text>
                                                <Text style={styles.cardSub}>
                                                    {environment.provisioner_kind}
                                                    {environment.workspace_root ? ` · ${environment.workspace_root}` : ''}
                                                </Text>
                                            </View>
                                            <View
                                                style={renderStatusBadgeStyle(environment.status)}
                                                testID='agent_environment.status_badge'
                                            >
                                                <Text style={styles.statusBadgeText}>
                                                    {getStatusBadgeLabel(environment.status)}
                                                </Text>
                                            </View>
                                        </View>

                                        <View style={styles.metaRow}>
                                            <FormattedText
                                                id='agents.harness.env.last_heartbeat'
                                                defaultMessage='Last heartbeat'
                                                style={styles.metaLabel}
                                            />
                                            <Text style={styles.metaValue}>
                                                {formatTimestamp(environment.last_heartbeat_at)}
                                            </Text>
                                        </View>
                                        <View style={styles.metaRow}>
                                            <FormattedText
                                                id='agents.harness.env.last_activity'
                                                defaultMessage='Last activity'
                                                style={styles.metaLabel}
                                            />
                                            <Text style={styles.metaValue}>
                                                {formatTimestamp(environment.last_activity_at)}
                                            </Text>
                                        </View>
                                        <View style={styles.metaRow}>
                                            <FormattedText
                                                id='agents.harness.env.idle_suspend'
                                                defaultMessage='Idle suspend'
                                                style={styles.metaLabel}
                                            />
                                            <Text style={styles.metaValue}>
                                                {`${environment.idle_suspend_minutes}m`}
                                            </Text>
                                        </View>
                                    </View>

                                    <View style={styles.actionsGrid}>
                                        <Pressable
                                            disabled={busyAction !== null || environment.status === 'ready'}
                                            onPress={handleWake}
                                            style={({pressed}) => [
                                                styles.primaryButton,
                                                (busyAction !== null || environment.status === 'ready') && styles.buttonDisabled,
                                                pressed && {opacity: 0.72},
                                            ]}
                                            testID='agent_environment.wake_button'
                                        >
                                            <CompassIcon
                                                name='play-outline'
                                                size={16}
                                                color={theme.buttonColor}
                                            />
                                            <FormattedText
                                                id='agents.harness.env.wake'
                                                defaultMessage='Wake'
                                                style={styles.primaryButtonText}
                                            />
                                        </Pressable>
                                        <Pressable
                                            disabled={busyAction !== null || environment.status === 'suspended'}
                                            onPress={handleSuspend}
                                            style={({pressed}) => [
                                                styles.secondaryButton,
                                                (busyAction !== null || environment.status === 'suspended') && styles.buttonDisabled,
                                                pressed && {opacity: 0.72},
                                            ]}
                                            testID='agent_environment.suspend_button'
                                        >
                                            <CompassIcon
                                                name='pause'
                                                size={16}
                                                color={theme.centerChannelColor}
                                            />
                                            <FormattedText
                                                id='agents.harness.env.suspend'
                                                defaultMessage='Suspend'
                                                style={styles.secondaryButtonText}
                                            />
                                        </Pressable>
                                        <Pressable
                                            disabled={busyAction !== null}
                                            onPress={() => setConfirmAction('recreate')}
                                            style={({pressed}) => [
                                                styles.secondaryButton,
                                                busyAction !== null && styles.buttonDisabled,
                                                pressed && {opacity: 0.72},
                                            ]}
                                            testID='agent_environment.recreate_button'
                                        >
                                            <CompassIcon
                                                name='refresh'
                                                size={16}
                                                color={theme.centerChannelColor}
                                            />
                                            <FormattedText
                                                id='agents.harness.env.recreate'
                                                defaultMessage='Recreate'
                                                style={styles.secondaryButtonText}
                                            />
                                        </Pressable>
                                        <Pressable
                                            disabled={busyAction !== null}
                                            onPress={() => setConfirmAction('delete')}
                                            style={({pressed}) => [
                                                styles.dangerButton,
                                                busyAction !== null && styles.buttonDisabled,
                                                pressed && {opacity: 0.72},
                                            ]}
                                            testID='agent_environment.delete_button'
                                        >
                                            <CompassIcon
                                                name='trash-can-outline'
                                                size={16}
                                                color={theme.dndIndicator}
                                            />
                                            <FormattedText
                                                id='agents.harness.env.delete'
                                                defaultMessage='Delete'
                                                style={styles.dangerButtonText}
                                            />
                                        </Pressable>
                                    </View>

                                    {confirmAction && (
                                        <View
                                            style={styles.confirmBox}
                                            testID='agent_environment.confirm_box'
                                        >
                                            <Text style={styles.confirmText}>
                                                {confirmAction === 'recreate' ?intl.formatMessage({
                                                    id: 'agents.harness.env.confirm_recreate',
                                                    defaultMessage: 'Recreating will tear down your current sandbox and provision a fresh environment. Active runs will be interrupted.',
                                                }) :intl.formatMessage({
                                                    id: 'agents.harness.env.confirm_delete',
                                                    defaultMessage: 'Deleting will permanently remove your sandbox pod and secrets. Continue?',
                                                })}
                                            </Text>
                                            <View style={styles.actionsGrid}>
                                                <Pressable
                                                    disabled={busyAction !== null}
                                                    onPress={confirmAction === 'recreate' ? handleRecreate : handleDelete}
                                                    style={styles.dangerButton}
                                                    testID='agent_environment.confirm_yes'
                                                >
                                                    <FormattedText
                                                        id='agents.harness.env.confirm_yes'
                                                        defaultMessage='Confirm'
                                                        style={styles.dangerButtonText}
                                                    />
                                                </Pressable>
                                                <Pressable
                                                    onPress={() => setConfirmAction(null)}
                                                    style={styles.secondaryButton}
                                                    testID='agent_environment.confirm_cancel'
                                                >
                                                    <FormattedText
                                                        id='agents.harness.env.confirm_cancel'
                                                        defaultMessage='Cancel'
                                                        style={styles.secondaryButtonText}
                                                    />
                                                </Pressable>
                                            </View>
                                        </View>
                                    )}
                                </>
                            ) : (
                                <View style={styles.emptyContainer}>
                                    <FormattedText
                                        id='agents.harness.env.no_environment'
                                        defaultMessage='No active agent environment. Tap below to provision one.'
                                        style={styles.emptyText}
                                    />
                                    <Pressable
                                        disabled={busyAction !== null}
                                        onPress={() => loadAll(false)}
                                        style={styles.primaryButton}
                                        testID='agent_environment.provision_button'
                                    >
                                        <FormattedText
                                            id='agents.harness.env.provision'
                                            defaultMessage='Provision environment'
                                            style={styles.primaryButtonText}
                                        />
                                    </Pressable>
                                </View>
                            )
                        )}

                        {activeTab === 'secrets' && (
                            secretsSupported ? (
                                <>
                                    <FormattedText
                                        id='agents.harness.secrets.hint'
                                        defaultMessage='Secrets are write-only and injected into your isolated sandbox. Secret values are never displayed after saving.'
                                        style={styles.hintText}
                                    />
                                    <View style={styles.card}>
                                        <TextInput
                                            style={styles.input}
                                            value={newSecretKey}
                                            onChangeText={setNewSecretKey}
                                            autoCapitalize='characters'
                                            autoCorrect={false}
                                            placeholder='OPENAI_API_KEY'
                                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                            testID='agent_environment.secrets.key_input'
                                        />
                                        <TextInput
                                            style={styles.input}
                                            value={newSecretValue}
                                            onChangeText={setNewSecretValue}
                                            secureTextEntry={true}
                                            autoCorrect={false}
                                            placeholder={intl.formatMessage({
                                                id: 'agents.harness.secrets.value_placeholder',
                                                defaultMessage: 'Secret value',
                                            })}
                                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                            testID='agent_environment.secrets.value_input'
                                        />
                                        <Pressable
                                            disabled={busyAction !== null}
                                            onPress={handleSaveSecret}
                                            style={[styles.primaryButton, busyAction !== null && styles.buttonDisabled]}
                                            testID='agent_environment.secrets.save_button'
                                        >
                                            <CompassIcon
                                                name='key-variant'
                                                size={16}
                                                color={theme.buttonColor}
                                            />
                                            <FormattedText
                                                id='agents.harness.secrets.save'
                                                defaultMessage='Save secret'
                                                style={styles.primaryButtonText}
                                            />
                                        </Pressable>
                                    </View>

                                    {secretKeys.length === 0 ? (
                                        <View style={styles.emptyContainer}>
                                            <FormattedText
                                                id='agents.harness.secrets.empty'
                                                defaultMessage='No user secrets configured yet.'
                                                style={styles.emptyText}
                                            />
                                        </View>
                                    ) : (
                                        secretKeys.map((key) => (
                                            <View
                                                key={key}
                                                style={styles.secretRow}
                                                testID={`agent_environment.secrets.row.${key}`}
                                            >
                                                <Text style={styles.secretKeyText}>{key}</Text>
                                                <Pressable
                                                    disabled={busyAction !== null}
                                                    onPress={() => handleDeleteSecret(key)}
                                                    style={styles.dangerButton}
                                                    testID={`agent_environment.secrets.delete.${key}`}
                                                >
                                                    <CompassIcon
                                                        name='trash-can-outline'
                                                        size={14}
                                                        color={theme.dndIndicator}
                                                    />
                                                    <FormattedText
                                                        id='agents.harness.secrets.delete'
                                                        defaultMessage='Remove'
                                                        style={styles.dangerButtonText}
                                                    />
                                                </Pressable>
                                            </View>
                                        ))
                                    )}
                                </>
                            ) : (
                                <View
                                    style={styles.alertInfo}
                                    testID='agent_environment.secrets.unsupported'
                                >
                                    <FormattedText
                                        id='agents.harness.secrets.unsupported'
                                        defaultMessage='Secret management is managed externally for your runner provisioner.'
                                        style={styles.alertInfoText}
                                    />
                                </View>
                            )
                        )}

                        {activeTab === 'providers' && (
                            <>
                                <View style={styles.sectionHeader}>
                                    <FormattedText
                                        id='agents.harness.providers.heading'
                                        defaultMessage='Probed Harness Providers'
                                        style={styles.sectionTitle}
                                    />
                                    <Pressable
                                        disabled={busyAction !== null}
                                        onPress={handleProbeProviders}
                                        style={[styles.secondaryButton, busyAction !== null && styles.buttonDisabled]}
                                        testID='agent_environment.providers.probe_button'
                                    >
                                        <CompassIcon
                                            name='refresh'
                                            size={15}
                                            color={theme.centerChannelColor}
                                        />
                                        <FormattedText
                                            id='agents.harness.providers.reprobe'
                                            defaultMessage='Re-probe'
                                            style={styles.secondaryButtonText}
                                        />
                                    </Pressable>
                                </View>

                                {providers.length === 0 ? (
                                    <View style={styles.emptyContainer}>
                                        <FormattedText
                                            id='agents.harness.providers.empty'
                                            defaultMessage='No providers reported yet. Wake your environment and re-probe.'
                                            style={styles.emptyText}
                                        />
                                    </View>
                                ) : (
                                    providers.map((prov) => (
                                        <View
                                            key={`${prov.driver_kind}-${prov.instance_key}`}
                                            style={styles.card}
                                            testID={`agent_environment.provider.${prov.driver_kind}`}
                                        >
                                            <View style={styles.cardHeader}>
                                                <View style={styles.providerTitle}>
                                                    <AgentProviderIcon
                                                        driverKind={prov.driver_kind}
                                                        size={17}
                                                        color={theme.centerChannelColor}
                                                    />
                                                    <Text style={[styles.cardTitle, styles.providerName]}>
                                                        {prov.display_name || formatDriverLabel(prov.driver_kind)}
                                                    </Text>
                                                </View>
                                                <View style={styles.chipWrap}>
                                                    {Boolean(prov.version) && (
                                                        <View style={styles.chip}>
                                                            <Text style={styles.chipText}>{prov.version}</Text>
                                                        </View>
                                                    )}
                                                    <View style={[styles.chip, prov.status === 'installing' && styles.statusBadgeWarning]}>
                                                        <Text style={styles.chipText}>
                                                            {prov.status === 'installing' ? intl.formatMessage({id: 'agents.harness.providers.status.installing', defaultMessage: 'Installing…'}) : prov.status}
                                                        </Text>
                                                    </View>
                                                    {prov.status !== 'installing' && (
                                                        <View style={styles.chip}>
                                                            <Text style={styles.chipText}>{prov.auth_status}</Text>
                                                        </View>
                                                    )}
                                                </View>
                                            </View>
                                            {prov.models && prov.models.length > 0 && (
                                                <View style={styles.chipWrap}>
                                                    {prov.models.map((m) => (
                                                        <View
                                                            key={m.id}
                                                            style={styles.chip}
                                                        >
                                                            <Text style={styles.chipText}>
                                                                {m.display_name || m.id}
                                                            </Text>
                                                        </View>
                                                    ))}
                                                </View>
                                            )}
                                            {renderProviderUsageLimits(prov.driver_kind, prov.usage_limits)}
                                        </View>
                                    ))
                                )}
                            </>
                        )}

                        {activeTab === 'threads' && (
                            <>
                                <View style={styles.card}>
                                    <FormattedText
                                        id='agents.harness.threads.new_heading'
                                        defaultMessage='Start New Agent Thread'
                                        style={styles.sectionTitle}
                                    />
                                    {eligibleProviders.length === 0 ? (
                                        <View
                                            style={styles.emptyContainer}
                                            testID='agent_environment.threads.connect_provider_cta'
                                        >
                                            <FormattedText
                                                id='agents.threads_list.connect_provider_description'
                                                defaultMessage='Connect a provider in Agent Settings to start a new chat.'
                                                style={styles.emptyText}
                                            />
                                            <Pressable
                                                onPress={() => setActiveTab('providers')}
                                                style={({pressed}) => [styles.primaryButton, pressed && {opacity: 0.72}]}
                                                testID='agent_environment.threads.connect_provider_button'
                                            >
                                                <FormattedText
                                                    id='agents.threads_list.connect_provider'
                                                    defaultMessage='Connect a provider'
                                                    style={styles.primaryButtonText}
                                                />
                                            </Pressable>
                                        </View>
                                    ) : (
                                        <>
                                            <View style={styles.chipWrap}>
                                                {eligibleProviders.map((p) => p.driver_kind).filter((d, i, arr) => arr.indexOf(d) === i).map((driver) => {
                                                    const active = effectiveNewThreadDriver === driver;
                                                    return (
                                                        <Pressable
                                                            key={driver}
                                                            onPress={() => setNewThreadDriver(driver)}
                                                            style={({pressed}) => [styles.chip, active && styles.chipSelected, pressed && {opacity: 0.72}]}
                                                            testID={`agent_environment.threads.driver.${driver}`}
                                                        >
                                                            <Text style={[styles.chipText, active && styles.chipTextSelected]}>
                                                                {formatDriverLabel(driver)}
                                                            </Text>
                                                        </Pressable>
                                                    );
                                                })}
                                            </View>
                                            <TextInput
                                                style={styles.input}
                                                value={newThreadPrompt}
                                                onChangeText={setNewThreadPrompt}
                                                placeholder={intl.formatMessage({
                                                    id: 'agents.harness.threads.prompt_placeholder',
                                                    defaultMessage: 'Optional initial prompt...',
                                                })}
                                                placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                                testID='agent_environment.threads.prompt_input'
                                            />
                                            <TextInput
                                                style={styles.input}
                                                value={newThreadCwd}
                                                onChangeText={setNewThreadCwd}
                                                autoCapitalize='none'
                                                autoCorrect={false}
                                                placeholder={environment?.workspace_root || '/workspace'}
                                                placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                                testID='agent_environment.threads.cwd_input'
                                            />
                                            <TextInput
                                                style={styles.input}
                                                value={newThreadTitle}
                                                onChangeText={setNewThreadTitle}
                                                placeholder={intl.formatMessage({
                                                    id: 'agents.harness.threads.title_placeholder',
                                                    defaultMessage: 'Optional thread title',
                                                })}
                                                placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                                testID='agent_environment.threads.title_input'
                                            />
                                            <Pressable
                                                disabled={busyAction !== null || !effectiveNewThreadDriver}
                                                onPress={handleCreateThread}
                                                style={({pressed}) => [
                                                    styles.primaryButton,
                                                    (busyAction !== null || !effectiveNewThreadDriver) && styles.buttonDisabled,
                                                    pressed && {opacity: 0.72},
                                                ]}
                                                testID='agent_environment.threads.create_button'
                                            >
                                                <CompassIcon
                                                    name='plus'
                                                    size={16}
                                                    color={theme.buttonColor}
                                                />
                                                <FormattedText
                                                    id='agents.harness.threads.create'
                                                    defaultMessage='New Thread'
                                                    style={styles.primaryButtonText}
                                                />
                                            </Pressable>
                                        </>
                                    )}
                                </View>

                                <View style={styles.filterRow}>
                                    <Pressable
                                        onPress={() => setShowArchived(false)}
                                        style={[styles.filterPill, !showArchived && styles.filterPillActive]}
                                        testID='agent_environment.threads.filter.active'
                                    >
                                        <FormattedText
                                            id='agents.harness.threads.active'
                                            defaultMessage='Active'
                                            style={[styles.filterPillText, !showArchived && styles.filterPillTextActive]}
                                        />
                                    </Pressable>
                                    <Pressable
                                        onPress={() => setShowArchived(true)}
                                        style={[styles.filterPill, showArchived && styles.filterPillActive]}
                                        testID='agent_environment.threads.filter.archived'
                                    >
                                        <FormattedText
                                            id='agents.harness.threads.archived_tab'
                                            defaultMessage='Archived'
                                            style={[styles.filterPillText, showArchived && styles.filterPillTextActive]}
                                        />
                                    </Pressable>
                                </View>

                                {filteredThreads.length === 0 ? (
                                    <View style={styles.emptyContainer}>
                                        <FormattedText
                                            id={showArchived ? 'agents.harness.threads.empty_archived' : 'agents.harness.threads.empty_active'}
                                            defaultMessage={showArchived ? 'No archived agent threads.' : 'No active agent threads yet.'}
                                            style={styles.emptyText}
                                        />
                                    </View>
                                ) : (
                                    filteredThreads.map((thread) => (
                                        <Pressable
                                            key={thread.id}
                                            onPress={() => handleOpenThread(thread)}
                                            style={styles.threadCard}
                                            testID={`agent_environment.thread.${thread.id}`}
                                        >
                                            <Text style={styles.cardTitle}>
                                                {thread.title || thread.id}
                                            </Text>
                                            <View style={styles.chipWrap}>
                                                <View style={styles.chip}>
                                                    <Text style={styles.chipText}>{formatDriverLabel(thread.driver_kind)}</Text>
                                                </View>
                                                {Boolean(thread.model) && (
                                                    <View style={styles.chip}>
                                                        <Text style={styles.chipText}>{thread.model}</Text>
                                                    </View>
                                                )}
                                            </View>
                                            <View style={styles.threadFooter}>
                                                <Text style={styles.cardSub}>
                                                    {formatTimestamp(thread.update_at)}
                                                </Text>
                                                <Pressable
                                                    disabled={busyAction !== null}
                                                    onPress={() => handleToggleArchiveThread(thread)}
                                                    style={styles.secondaryButton}
                                                    testID={`agent_environment.thread.${thread.id}.archive_toggle`}
                                                >
                                                    <CompassIcon
                                                        name={thread.archived_at > 0 ? 'archive-arrow-up-outline' : 'archive-outline'}
                                                        size={14}
                                                        color={theme.centerChannelColor}
                                                    />
                                                    <FormattedText
                                                        id={thread.archived_at > 0 ? 'agents.harness.threads.unarchive' : 'agents.harness.threads.archive'}
                                                        defaultMessage={thread.archived_at > 0 ? 'Restore' : 'Archive'}
                                                        style={styles.secondaryButtonText}
                                                    />
                                                </Pressable>
                                            </View>
                                        </Pressable>
                                    ))
                                )}
                            </>
                        )}
                    </ScrollView>
                )}
            </View>
        </View>
    );
};

export default AgentEnvironmentScreen;
