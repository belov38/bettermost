// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useLocalSearchParams} from 'expo-router';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {defineMessages, type IntlShape, useIntl} from 'react-intl';
import {
    Alert,
    Platform,
    Pressable,
    RefreshControl,
    ScrollView,
    Text,
    TextInput,
    View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {
    deleteHarnessEnvironment,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessSecretKeys,
    isSecureSecretTransport,
    probeHarnessProviders,
    recreateHarnessEnvironment,
    suspendHarnessEnvironment,
    syncHarnessSecrets,
    wakeHarnessEnvironment,
} from '@agents/actions/remote/harness';
import {TOUCH_TARGET_SIZE} from '@agents/constants';
import useAgentStatusBar from '@agents/hooks/use_agent_status_bar';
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
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {getSupportedDeviceTimezone} from '@utils/timezone';

import AgentConnections, {settingsTitles} from './agent_connections';
import SecretTemplatesForm from './secret_templates_form';

import type {
    AgentDriverKind,
    AgentEnvironmentStatus,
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

function formatTimestamp(ms: number | undefined, intl: IntlShape): string {
    if (!ms || ms <= 0) {
        return '—';
    }
    return intl.formatDate(ms, {
        timeZone: getSupportedDeviceTimezone(),
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

// The server stores this literal in AgentEnvironment.name. FormatJS compiles
// defaultMessage to an AST, so it cannot serve as the stored value.
const DEFAULT_WORKSPACE_NAME = 'Personal Workspace';

const workspaceLabels = defineMessages({
    personal: {id: 'agents.workspace.personal', defaultMessage: 'Personal Workspace'},
    external: {id: 'agents.workspace.external', defaultMessage: 'External'},
    offline: {id: 'agents.workspace.offline', defaultMessage: 'Your agent workspace is offline. Connect it and try again.'},
    actionError: {id: 'agents.harness.env.action_error', defaultMessage: 'Operation failed. Please try again.'},
});

const workspaceStatuses = defineMessages({
    provisioning: {id: 'agents.workspace.preparing', defaultMessage: 'Preparing'},
    suspended: {id: 'agents.workspace.paused', defaultMessage: 'Paused'},
    waking: {id: 'agents.workspace.starting', defaultMessage: 'Starting'},
    ready: {id: 'agents.workspace.ready', defaultMessage: 'Ready'},
    degraded: {id: 'agents.workspace.degraded', defaultMessage: 'Limited availability'},
    error: {id: 'agents.workspace.error', defaultMessage: 'Error'},
});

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
        minHeight: 52,
        paddingHorizontal: 8,
    },
    headerSide: {
        width: 56,
        flexDirection: 'row',
        alignItems: 'center',
    },
    headerIconButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerCenter: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerTitle: {
        color: theme.sidebarText,
        ...golosTypography('Heading', 300),
    },
    mainContent: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
        overflow: 'hidden',
    },
    scrollContent: {
        width: '100%',
        maxWidth: 680,
        alignSelf: 'center',
        paddingHorizontal: 20,
        paddingTop: 12,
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
        ...golosTypography('Body', 75),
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
        ...golosTypography('Body', 75),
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
        ...golosTypography('Body', 100),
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
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    cardDetails: {
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 180,
    },
    cardTitle: {
        color: theme.centerChannelColor,
        ...golosTypography('Heading', 200),
    },
    cardSub: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...golosTypography('Body', 75),
    },
    statusBadge: {
        maxWidth: '100%',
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
        ...golosTypography('Body', 50, 'SemiBold'),
    },
    metaRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        paddingVertical: 4,
        borderTopWidth: 1,
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    metaLabel: {
        flex: 1,
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...golosTypography('Body', 75),
    },
    metaValue: {
        flexShrink: 1,
        textAlign: 'right',
        color: theme.centerChannelColor,
        ...golosTypography('Body', 75, 'SemiBold'),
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
        ...golosTypography('Body', 75, 'SemiBold'),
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
        ...golosTypography('Body', 75, 'SemiBold'),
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
        ...golosTypography('Body', 75, 'SemiBold'),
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
        ...golosTypography('Body', 75),
    },
    hintText: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...golosTypography('Body', 75),
    },
    input: {
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
        borderRadius: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        color: theme.centerChannelColor,
        backgroundColor: theme.centerChannelBg,
        ...golosTypography('Body', 100),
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
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    emptyContainer: {
        padding: 24,
        alignItems: 'center',
        gap: 10,
    },
    emptyText: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        textAlign: 'center',
        ...golosTypography('Body', 100),
    },
    usageSection: {
        borderTopWidth: 1,
        borderTopColor: changeOpacity(theme.centerChannelColor, 0.08),
        paddingTop: 8,
        gap: 8,
    },
    usageHeading: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...golosTypography('Body', 50, 'SemiBold'),
    },
    usageGroup: {
        gap: 6,
    },
    usageFamilyLabel: {
        color: changeOpacity(theme.centerChannelColor, 0.56),
        textTransform: 'uppercase',
        ...golosTypography('Body', 25, 'SemiBold'),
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
        ...golosTypography('Body', 75),
    },
    usagePercent: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 75, 'SemiBold'),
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
        ...golosTypography('Body', 50),
    },
    usageNoticeText: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...golosTypography('Body', 75),
    },
}));

const AgentEnvironmentScreen = ({isHarnessEnabled}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const insets = useSafeAreaInsets();
    useAgentStatusBar(theme.sidebarBg);
    const styles = getStyleSheet(theme);

    const {environment, providers, secretKeys, secretsSupported, secretTemplates, sharedEnvKeys} = useHarnessState(serverUrl);

    // Only localize the server's default name. Custom names and paths are user data.
    const workspaceName = environment?.name === DEFAULT_WORKSPACE_NAME ? intl.formatMessage(workspaceLabels.personal) : environment?.name || environment?.id;
    const provisionerNames = {
        external: intl.formatMessage(workspaceLabels.external),
        k8s: 'Kubernetes',
        docker: 'Docker',
    };
    const keyTransportAllowed = isSecureSecretTransport(serverUrl);
    const customSecretKeys = useMemo(() => {
        const templateKeys = new Set(secretTemplates.map((t) => t.key));
        return secretKeys.filter((k) => !templateKeys.has(k));
    }, [secretKeys, secretTemplates]);
    const initialTabParam = useSafeInitialTabParam();

    const [activeTab, setActiveTab] = useState<Exclude<TabKey, 'threads'>>(() => {
        const pendingTab = consumePendingAgentEnvironmentTab();
        const selected = initialTabParam || pendingTab;
        return selected === 'secrets' || selected === 'environment' ? selected : 'providers';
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

    const loadId = useRef(0);
    const openTab = useCallback((tab: Exclude<TabKey, 'threads'>) => {
        setErrorMessage(null);
        setStatusMessage(null);
        setConfirmAction(null);
        setNewSecretKey('');
        setNewSecretValue('');
        setActiveTab(tab);
    }, []);

    const exit = useCallback(() => {
        if (activeTab === 'providers') {
            navigateBack();
        } else {
            openTab('providers');
        }
    }, [activeTab, openTab]);

    useAndroidHardwareBackHandler(Screens.AGENT_ENVIRONMENT, exit);

    const loadAll = useCallback(async (isRefresh = false) => {
        if (!isHarnessEnabled || (activeTab === 'secrets' && !keyTransportAllowed)) {
            setLoading(false);
            setRefreshing(false);
            return;
        }
        if (isRefresh) {
            setRefreshing(true);
        } else {
            setLoading(true);
        }
        setErrorMessage(null);

        const id = ++loadId.current;
        const loadTab = {
            providers: fetchHarnessProviders,
            secrets: fetchHarnessSecretKeys,
            environment: fetchHarnessEnvironment,
        }[activeTab];
        const result = await loadTab(serverUrl);
        if (id !== loadId.current) {
            return;
        }
        if (result.error) {
            setErrorMessage(intl.formatMessage({
                id: 'agents.harness.env.load_error',
                defaultMessage: 'Couldn’t load these settings. Pull down to try again.',
            }));
        }
        setLoading(false);
        setRefreshing(false);
    }, [activeTab, isHarnessEnabled, keyTransportAllowed, serverUrl, intl]);

    useEffect(() => {
        loadAll(false);
        return () => {
            loadId.current += 1;
        };
    }, [loadAll]);

    const runAction = useCallback(async (
        name: string,
        fn: () => Promise<{error?: string; errorId?: string}>,
        successMsg?: string,
    ): Promise<boolean> => {
        setBusyAction(name);
        setErrorMessage(null);
        setStatusMessage(null);
        setConfirmAction(null);
        const id = loadId.current;
        const res = await fn();
        setBusyAction(null);
        if (id !== loadId.current) {
            return false;
        }
        if (res.error) {
            const offline = res.errorId === 'api.agent_harness.runner_not_connected.app_error' ||
                res.errorId === 'api.agent_harness.runner_offline.app_error';
            setErrorMessage(intl.formatMessage(offline ? workspaceLabels.offline : workspaceLabels.actionError));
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
            intl.formatMessage({id: 'agents.harness.env.waking', defaultMessage: 'Starting the agent workspace…'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleSuspend = useCallback(() => {
        runAction(
            'suspend',
            () => suspendHarnessEnvironment(serverUrl, false),
            intl.formatMessage({id: 'agents.harness.env.suspended', defaultMessage: 'Agent workspace paused.'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleRecreate = useCallback(async () => {
        const ok = await runAction(
            'recreate',
            () => recreateHarnessEnvironment(serverUrl),
            intl.formatMessage({id: 'agents.harness.env.recreated', defaultMessage: 'Agent workspace recreated.'}),
        );
        if (ok) {
            fetchHarnessProviders(serverUrl);
        }
    }, [runAction, serverUrl, intl]);

    const handleDelete = useCallback(() => {
        runAction(
            'delete',
            () => deleteHarnessEnvironment(serverUrl),
            intl.formatMessage({id: 'agents.harness.env.deleted', defaultMessage: 'Agent workspace deleted.'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleSaveSecret = useCallback(async () => {
        const key = newSecretKey.trim().toUpperCase();
        if (!SECRET_KEY_RE.test(key)) {
            setErrorMessage(intl.formatMessage({
                id: 'agents.harness.secrets.invalid_key',
                defaultMessage: 'Use uppercase letters, numbers and underscores. Start the name with a letter.',
            }));
            return;
        }
        if (sharedEnvKeys.includes(key)) {
            setErrorMessage(intl.formatMessage({
                id: 'agents.harness.secrets.shared_key',
                defaultMessage: 'Your administrator manages {key} for every workspace, so it cannot be set here.',
            }, {key}));
            return;
        }
        if (!newSecretValue) {
            setErrorMessage(intl.formatMessage({
                id: 'agents.harness.secrets.empty_value',
                defaultMessage: 'Enter a value for this key.',
            }));
            return;
        }
        const ok = await runAction(
            'secret-save',
            () => syncHarnessSecrets(serverUrl, {[key]: newSecretValue}, []),
            intl.formatMessage({id: 'agents.harness.secrets.saved', defaultMessage: 'Access key saved.'}),
        );
        if (ok) {
            setNewSecretKey('');
            setNewSecretValue('');
        }
    }, [newSecretKey, newSecretValue, sharedEnvKeys, runAction, serverUrl, intl]);

    const handleSaveTemplateSecrets = useCallback((set: Record<string, string>) => runAction(
        'secret-templates-save',
        () => syncHarnessSecrets(serverUrl, set, []),
        intl.formatMessage({id: 'agents.harness.secret_templates.saved', defaultMessage: 'Credentials saved.'}),
    ), [runAction, serverUrl, intl]);

    const removeSecret = useCallback((key: string) => {
        runAction(
            `secret-del-${key}`,
            () => syncHarnessSecrets(serverUrl, {}, [key]),
            intl.formatMessage({id: 'agents.harness.secrets.deleted', defaultMessage: 'Access key removed.'}),
        );
    }, [runAction, serverUrl, intl]);

    const handleDeleteSecret = useCallback((key: string) => {
        Alert.alert(
            intl.formatMessage({id: 'agents.settings.remove_key', defaultMessage: 'Remove {key}?'}, {key}),
            intl.formatMessage({id: 'agents.settings.remove_key_hint', defaultMessage: 'Services using this key may stop working.'}),
            [
                {text: intl.formatMessage({id: 'mobile.post.cancel', defaultMessage: 'Cancel'}), style: 'cancel'},
                {
                    text: intl.formatMessage({id: 'agents.harness.secrets.delete', defaultMessage: 'Remove'}),
                    style: 'destructive',
                    onPress: () => removeSecret(key),
                },
            ],
        );
    }, [intl, removeSecret]);

    const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        return () => {
            if (probeTimerRef.current) {
                clearTimeout(probeTimerRef.current);
            }
        };
    }, [activeTab, serverUrl]);

    const handleProbeProviders = useCallback(async () => {
        const checking = intl.formatMessage({id: 'agents.harness.providers.probe_requested', defaultMessage: 'Checking your AI accounts…'});
        const ok = await runAction(
            'probe',
            () => probeHarnessProviders(serverUrl),
            checking,
        );
        if (ok) {
            if (probeTimerRef.current) {
                clearTimeout(probeTimerRef.current);
            }
            probeTimerRef.current = setTimeout(() => {
                probeTimerRef.current = null;
                setStatusMessage(null);
                loadAll(true);
            }, 3500);
        }
    }, [runAction, serverUrl, intl, loadAll]);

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
                    defaultMessage: 'Couldn’t read your usage limits. Check account status again.',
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

    return (
        <View
            style={[styles.container, {paddingLeft: insets.left, paddingRight: insets.right}]}
            testID={isHarnessEnabled ? 'agent_environment.screen' : 'agent_environment.disabled'}
        >
            <View style={[styles.headerContainer, {paddingTop: insets.top}]}>
                <View style={styles.headerContent}>
                    <View style={styles.headerSide}>
                        <Pressable
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage({id: 'generic.back', defaultMessage: 'Back'})}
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
                        <Text
                            style={styles.headerTitle}
                            accessibilityRole='header'
                        >
                            {intl.formatMessage(settingsTitles[activeTab])}
                        </Text>
                    </View>
                    <View style={styles.headerSide}/>
                </View>
            </View>

            <View style={styles.mainContent}>
                {!isHarnessEnabled && (
                    <View style={styles.emptyContainer}>
                        <FormattedText
                            id='agents.harness.env.disabled'
                            defaultMessage='Agents are not available for this account.'
                            style={styles.emptyText}
                        />
                    </View>
                )}
                {isHarnessEnabled && loading && (
                    <Loading
                        containerStyle={styles.loadingContainer}
                        size='large'
                        color={theme.buttonBg}
                    />
                )}
                {isHarnessEnabled && !loading && (
                    <ScrollView
                        keyboardShouldPersistTaps='handled'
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
                                <Text
                                    style={styles.alertErrorText}
                                    accessibilityRole='alert'
                                >
                                    {errorMessage}
                                </Text>
                            </View>
                        )}

                        {Boolean(statusMessage) && (
                            <View
                                style={styles.alertSuccess}
                                testID='agent_environment.status_alert'
                            >
                                <Text
                                    style={styles.alertSuccessText}
                                    accessibilityLiveRegion='polite'
                                >
                                    {statusMessage}
                                </Text>
                            </View>
                        )}

                        {activeTab === 'environment' && (
                            environment ? (
                                <>
                                    <View style={styles.card}>
                                        <View style={styles.cardHeader}>
                                            <View style={styles.cardDetails}>
                                                <Text style={styles.cardTitle}>
                                                    {workspaceName}
                                                </Text>
                                                <Text style={styles.cardSub}>
                                                    {provisionerNames[environment.provisioner_kind] || environment.provisioner_kind}
                                                    {environment.workspace_root ? ` · ${environment.workspace_root}` : ''}
                                                </Text>
                                            </View>
                                            <View
                                                style={renderStatusBadgeStyle(environment.status)}
                                                testID='agent_environment.status_badge'
                                            >
                                                <Text style={styles.statusBadgeText}>
                                                    {intl.formatMessage(workspaceStatuses[environment.status])}
                                                </Text>
                                            </View>
                                        </View>

                                        <View style={styles.metaRow}>
                                            <FormattedText
                                                id='agents.harness.env.last_heartbeat'
                                                defaultMessage='Last connection'
                                                style={styles.metaLabel}
                                            />
                                            <Text style={styles.metaValue}>
                                                {formatTimestamp(environment.last_heartbeat_at, intl)}
                                            </Text>
                                        </View>
                                        <View style={styles.metaRow}>
                                            <FormattedText
                                                id='agents.harness.env.last_activity'
                                                defaultMessage='Last activity'
                                                style={styles.metaLabel}
                                            />
                                            <Text style={styles.metaValue}>
                                                {formatTimestamp(environment.last_activity_at, intl)}
                                            </Text>
                                        </View>
                                        <View style={styles.metaRow}>
                                            <FormattedText
                                                id='agents.harness.env.idle_suspend'
                                                defaultMessage='Pause after inactivity'
                                                style={styles.metaLabel}
                                            />
                                            <Text style={styles.metaValue}>
                                                {intl.formatMessage({id: 'agents.harness.providers.usage_limits.duration_minutes', defaultMessage: '{minutes}m'}, {minutes: environment.idle_suspend_minutes})}
                                            </Text>
                                        </View>
                                    </View>

                                    <View style={styles.actionsGrid}>
                                        <Pressable
                                            accessibilityRole='button'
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
                                                defaultMessage='Start'
                                                style={styles.primaryButtonText}
                                            />
                                        </Pressable>
                                        <Pressable
                                            accessibilityRole='button'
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
                                                defaultMessage='Pause'
                                                style={styles.secondaryButtonText}
                                            />
                                        </Pressable>
                                        <Pressable
                                            accessibilityRole='button'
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
                                            accessibilityRole='button'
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
                                                    defaultMessage: 'Recreating the workspace will stop active tasks and replace the current workspace. Continue?',
                                                }) :intl.formatMessage({
                                                    id: 'agents.harness.env.confirm_delete',
                                                    defaultMessage: 'Deleting the workspace also permanently removes its access keys. Continue?',
                                                })}
                                            </Text>
                                            <View style={styles.actionsGrid}>
                                                <Pressable
                                                    accessibilityRole='button'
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
                                                    accessibilityRole='button'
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
                                        defaultMessage='No agent workspace is available. Check again or contact your administrator.'
                                        style={styles.emptyText}
                                    />
                                    <Pressable
                                        accessibilityRole='button'
                                        disabled={busyAction !== null}
                                        onPress={() => loadAll(false)}
                                        style={styles.primaryButton}
                                        testID='agent_environment.provision_button'
                                    >
                                        <FormattedText
                                            id='agents.harness.env.provision'
                                            defaultMessage='Check again'
                                            style={styles.primaryButtonText}
                                        />
                                    </Pressable>
                                </View>
                            )
                        )}

                        {activeTab === 'secrets' && !keyTransportAllowed && (
                            <View
                                style={styles.alertInfo}
                                testID='agent_environment.secrets.insecure'
                            >
                                <FormattedText
                                    id='agents.secret_request.https_required'
                                    defaultMessage='A secure HTTPS connection is required to submit secrets.'
                                    style={styles.alertInfoText}
                                />
                            </View>
                        )}
                        {activeTab === 'secrets' && keyTransportAllowed && (
                            secretsSupported ? (
                                <>
                                    {secretTemplates.length > 0 && (
                                        <SecretTemplatesForm
                                            templates={secretTemplates}
                                            secretKeys={secretKeys}
                                            disabled={busyAction !== null}
                                            onSave={handleSaveTemplateSecrets}
                                            onRemove={handleDeleteSecret}
                                        />
                                    )}
                                    <FormattedText
                                        id='agents.harness.secrets.hint'
                                        defaultMessage='Only add keys requested by your administrator. Agents can use these keys in your workspace. You cannot view a key again after saving it.'
                                        style={styles.hintText}
                                    />
                                    <View style={styles.card}>
                                        <TextInput
                                            accessibilityLabel={intl.formatMessage({id: 'agents.settings.key_name', defaultMessage: 'Key name'})}
                                            style={styles.input}
                                            value={newSecretKey}
                                            onChangeText={setNewSecretKey}
                                            autoCapitalize='characters'
                                            autoCorrect={false}
                                            placeholder={intl.formatMessage({id: 'agents.settings.key_name', defaultMessage: 'Key name'})}
                                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                            testID='agent_environment.secrets.key_input'
                                        />
                                        <TextInput
                                            accessibilityLabel={intl.formatMessage({id: 'agents.harness.secrets.value_placeholder', defaultMessage: 'Key value'})}
                                            style={styles.input}
                                            value={newSecretValue}
                                            onChangeText={setNewSecretValue}
                                            secureTextEntry={true}
                                            autoCapitalize='none'
                                            autoComplete='off'
                                            autoCorrect={false}
                                            placeholder={intl.formatMessage({
                                                id: 'agents.harness.secrets.value_placeholder',
                                                defaultMessage: 'Key value',
                                            })}
                                            placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                                            testID='agent_environment.secrets.value_input'
                                        />
                                        <Pressable
                                            accessibilityRole='button'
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
                                                defaultMessage='Save key'
                                                style={styles.primaryButtonText}
                                            />
                                        </Pressable>
                                    </View>

                                    {customSecretKeys.length === 0 ? (
                                        <View style={styles.emptyContainer}>
                                            <FormattedText
                                                id='agents.harness.secrets.empty'
                                                defaultMessage='No access keys saved.'
                                                style={styles.emptyText}
                                            />
                                        </View>
                                    ) : (
                                        customSecretKeys.map((key) => (
                                            <View
                                                key={key}
                                                style={styles.secretRow}
                                                testID={`agent_environment.secrets.row.${key}`}
                                            >
                                                <Text style={styles.secretKeyText}>{key}</Text>
                                                <Pressable
                                                    accessibilityRole='button'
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
                                        defaultMessage='Your organization manages access keys outside Bettermost.'
                                        style={styles.alertInfoText}
                                    />
                                </View>
                            )
                        )}

                        {activeTab === 'providers' && (
                            <AgentConnections
                                providers={providers}
                                checking={busyAction !== null}
                                onCheck={handleProbeProviders}
                                onOpen={openTab}
                                renderUsage={renderProviderUsageLimits}
                            />
                        )}
                    </ScrollView>
                )}
            </View>
        </View>
    );
};

export default AgentEnvironmentScreen;
