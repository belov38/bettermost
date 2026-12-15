// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {FlashList, type ListRenderItem} from '@shopify/flash-list';
import {useLocalSearchParams} from 'expo-router';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {useIntl} from 'react-intl';
import {
    ActivityIndicator,
    KeyboardAvoidingView,
    Platform,
    Pressable,
    RefreshControl,
    Text,
    TextInput,
    View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {
    createHarnessThread,
    fetchHarnessProviders,
    fetchHarnessThreads,
} from '@agents/actions/remote/harness';
import AgentProviderIcon from '@agents/components/agent_provider_icon';
import {filterEligibleProviders} from '@agents/provider_eligibility';
import {consumePendingOpenAgentComposer, goToAgentEnvironment} from '@agents/screens/navigation';
import {useHarnessState} from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import FormattedRelativeTime from '@components/formatted_relative_time';
import FormattedText from '@components/formatted_text';
import Loading from '@components/loading';
import {Screens} from '@constants';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {navigateBack} from '@screens/navigation';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentDriverKind, AgentThread} from '@agents/types';

type Props = {
    initialOpenComposer?: boolean;
};

const ACTIVE_STATUSES = new Set<string>([
    'queued',
    'provisioning_environment',
    'running',
    'waiting_approval',
    'waiting_input',
]);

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
    headerLeft: {
        width: 88,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 4,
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
    headerRight: {
        width: 88,
        flexDirection: 'row',
        justifyContent: 'flex-end',
        alignItems: 'center',
        paddingHorizontal: 4,
    },
    mainContent: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
        overflow: 'hidden',
    },
    filterBar: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    filterChip: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.06),
    },
    filterChipActive: {
        backgroundColor: changeOpacity(theme.buttonBg, 0.14),
    },
    filterChipText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 75, 'SemiBold'),
    },
    filterChipTextActive: {
        color: theme.buttonBg,
    },
    composerCard: {
        margin: 16,
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.14),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 10,
    },
    composerHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    composerTitle: {
        color: theme.centerChannelColor,
        ...typography('Heading', 200),
    },
    providerRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
    },
    providerChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.16),
    },
    providerChipSelected: {
        borderColor: theme.buttonBg,
        backgroundColor: changeOpacity(theme.buttonBg, 0.12),
    },
    providerChipText: {
        color: changeOpacity(theme.centerChannelColor, 0.78),
        ...typography('Body', 75, 'SemiBold'),
    },
    providerChipTextSelected: {
        color: theme.buttonBg,
    },
    connectProviderBox: {
        gap: 10,
    },
    connectProviderText: {
        color: changeOpacity(theme.centerChannelColor, 0.78),
        ...typography('Body', 100),
    },
    providersLoadingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 6,
    },
    promptInput: {
        minHeight: 72,
        maxHeight: 140,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.16),
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        color: theme.centerChannelColor,
        backgroundColor: theme.centerChannelBg,
        textAlignVertical: 'top',
        ...typography('Body', 100),
    },
    composerActions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 8,
    },
    secondaryButton: {
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.2),
    },
    secondaryButtonText: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    primaryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingHorizontal: 16,
        paddingVertical: 9,
        borderRadius: 6,
        backgroundColor: theme.buttonBg,
    },
    primaryButtonDisabled: {
        opacity: 0.5,
    },
    primaryButtonText: {
        color: theme.buttonColor,
        ...typography('Body', 75, 'SemiBold'),
    },
    errorBanner: {
        marginHorizontal: 16,
        marginTop: 10,
        padding: 10,
        borderRadius: 8,
        backgroundColor: changeOpacity(theme.errorTextColor, 0.12),
    },
    errorBannerText: {
        color: theme.errorTextColor,
        ...typography('Body', 75),
    },
    threadItem: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 18,
        paddingVertical: 14,
        borderBottomWidth: 1,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.08),
        gap: 12,
    },
    threadBody: {
        flex: 1,
        gap: 4,
    },
    threadTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    threadTitle: {
        flex: 1,
        color: theme.centerChannelColor,
        ...typography('Body', 200, 'SemiBold'),
    },
    threadMetaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    driverBadge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 10,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    driverBadgeText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 50, 'SemiBold'),
    },
    statusBadge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 10,
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.16),
    },
    statusBadgeText: {
        color: theme.centerChannelColor,
        ...typography('Body', 50, 'SemiBold'),
    },
    timestamp: {
        color: changeOpacity(theme.centerChannelColor, 0.56),
        ...typography('Body', 75),
    },
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: theme.centerChannelBg,
    },
    emptyContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 32,
        paddingTop: 96,
        gap: 10,
    },
    emptyTitle: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...typography('Body', 400, 'SemiBold'),
    },
    emptyDescription: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        textAlign: 'center',
        ...typography('Body', 100),
    },
}));

function useSafeOpenComposerParam(fallback = false): boolean {
    try {
        const params = useLocalSearchParams<{openComposer?: string | string[]}>();
        const raw = Array.isArray(params?.openComposer) ? params.openComposer[0] : params?.openComposer;
        if (raw === '1' || raw === 'true') {
            return true;
        }
    } catch {
        // Ignore when rendered outside Expo Router in unit tests.
    }
    return fallback;
}

const HarnessThreadsListView = ({initialOpenComposer = false}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const insets = useSafeAreaInsets();
    const styles = getStyleSheet(theme);
    const openParam = useSafeOpenComposerParam(initialOpenComposer);

    const {threadsById, providers, providersLoaded, runDetailsByRunId} = useHarnessState(serverUrl);
    const initialLoadDone = useRef(false);

    const activeStatusByThreadId = useMemo(() => {
        const map: Record<string, string> = {};
        for (const detail of Object.values(runDetailsByRunId)) {
            const run = detail?.run;
            if (!run?.agent_thread_id) {
                continue;
            }
            const status = (run.status || '').toLowerCase();
            if (ACTIVE_STATUSES.has(status)) {
                map[run.agent_thread_id] = status;
            }
        }
        return map;
    }, [runDetailsByRunId]);
    const [loading, setLoading] = useState(() => Object.keys(threadsById).length === 0);
    const [refreshing, setRefreshing] = useState(false);
    const [showArchived, setShowArchived] = useState(false);
    const [composerOpen, setComposerOpen] = useState(() => openParam || consumePendingOpenAgentComposer());
    const [selectedDriver, setSelectedDriver] = useState<AgentDriverKind | ''>('');
    const [prompt, setPrompt] = useState('');
    const [creating, setCreating] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [providersFetchSettled, setProvidersFetchSettled] = useState(providersLoaded);
    const [providersError, setProvidersError] = useState<string | null>(null);

    const eligibleProviders = useMemo(() => {
        return filterEligibleProviders(providers);
    }, [providers]);

    const isProvidersReady = providersLoaded || providersFetchSettled;

    const effectiveDriver: AgentDriverKind | '' = useMemo(() => {
        if (selectedDriver && eligibleProviders.some((p) => p.driver_kind === selectedDriver)) {
            return selectedDriver;
        }
        return eligibleProviders[0]?.driver_kind ?? '';
    }, [eligibleProviders, selectedDriver]);

    const threads = useMemo(() => {
        return Object.values(threadsById).
            filter((t) => Boolean(t?.id) && Boolean(t.root_post_id) && (showArchived ? t.archived_at > 0 : t.archived_at === 0)).
            sort((a, b) => (b.update_at || b.create_at) - (a.update_at || a.create_at));
    }, [threadsById, showArchived]);

    const refreshData = useCallback(async (isRefresh = false) => {
        if (isRefresh) {
            setRefreshing(true);
        }
        const [activeRes, archivedRes, providersRes] = await Promise.all([
            fetchHarnessThreads(serverUrl, false),
            fetchHarnessThreads(serverUrl, true),
            fetchHarnessProviders(serverUrl),
        ]);
        setProvidersFetchSettled(true);
        if (providersRes.error) {
            setProvidersError(providersRes.error);
        } else {
            setProvidersError(null);
        }
        if (isRefresh) {
            setRefreshing(false);
        }
        if (activeRes.error && archivedRes.error && Object.keys(threadsById).length === 0) {
            setErrorMessage(activeRes.error);
        } else {
            setErrorMessage(null);
        }
        if (!initialLoadDone.current) {
            initialLoadDone.current = true;
            setLoading(false);
        }
    }, [serverUrl, threadsById]);

    useEffect(() => {
        if (Object.keys(threadsById).length > 0) {
            initialLoadDone.current = true;
            setLoading(false);
        }
        refreshData();
    }, []); // eslint-disable-line react-hooks/exhaustive-deps -- run on mount

    const exit = useCallback(() => {
        navigateBack();
    }, []);

    useAndroidHardwareBackHandler(Screens.AGENT_THREADS_LIST, exit);

    const handleRefresh = useCallback(() => {
        refreshData(true);
    }, [refreshData]);

    const handleRetryProviders = useCallback(() => {
        setProvidersError(null);
        setProvidersFetchSettled(false);
        refreshData(false);
    }, [refreshData]);

    const handleOpenThread = useCallback(async (thread: AgentThread) => {
        if (thread.root_post_id) {
            await fetchAndSwitchToThread(serverUrl, thread.root_post_id, false);
        }
    }, [serverUrl]);

    const handleCreateChat = useCallback(async () => {
        const trimmed = prompt.trim();
        if (!trimmed || creating || !effectiveDriver) {
            return;
        }
        setCreating(true);
        setErrorMessage(null);
        const res = await createHarnessThread(serverUrl, {
            ...(effectiveDriver ? {driver_kind: effectiveDriver} : {}),
            initial_prompt: trimmed,
        });
        setCreating(false);
        if (res.error) {
            setErrorMessage(res.error);
            return;
        }
        setPrompt('');
        setComposerOpen(false);
        if (res.data?.root_post_id) {
            await fetchAndSwitchToThread(serverUrl, res.data.root_post_id, false);
        }
    }, [creating, effectiveDriver, prompt, serverUrl]);

    const renderItem: ListRenderItem<AgentThread> = useCallback(({item}) => {
        const title = item.title?.trim() || intl.formatMessage({
            id: 'agents.threads_list.untitled',
            defaultMessage: 'New agent chat',
        });
        const status = activeStatusByThreadId[item.id] || '';
        const isActive = ACTIVE_STATUSES.has(status);
        const timestamp = item.update_at || item.create_at;

        return (
            <Pressable
                onPress={() => handleOpenThread(item)}
                style={({pressed}) => [styles.threadItem, pressed && {opacity: 0.72}]}
                testID={`agent_threads_list.harness_thread.${item.id}`}
            >
                <AgentProviderIcon
                    driverKind={item.driver_kind}
                    size={22}
                    color={isActive ? theme.onlineIndicator : changeOpacity(theme.centerChannelColor, 0.56)}
                />
                <View style={styles.threadBody}>
                    <View style={styles.threadTitleRow}>
                        <Text
                            style={styles.threadTitle}
                            numberOfLines={1}
                            ellipsizeMode='tail'
                        >
                            {title}
                        </Text>
                    </View>
                    <View style={styles.threadMetaRow}>
                        <View style={styles.driverBadge}>
                            <Text style={styles.driverBadgeText}>
                                {formatDriverLabel(item.driver_kind)}
                            </Text>
                        </View>
                        {isActive && (
                            <View style={styles.statusBadge}>
                                <Text style={styles.statusBadgeText}>
                                    {status.replace(/_/g, ' ')}
                                </Text>
                            </View>
                        )}
                        {timestamp > 0 && (
                            <FormattedRelativeTime
                                value={timestamp}
                                style={styles.timestamp}
                            />
                        )}
                    </View>
                </View>
                <CompassIcon
                    name='chevron-right'
                    size={20}
                    color={changeOpacity(theme.centerChannelColor, 0.4)}
                />
            </Pressable>
        );
    }, [activeStatusByThreadId, handleOpenThread, intl, styles, theme]);

    const renderEmptyState = useCallback(() => (
        <View style={styles.emptyContainer}>
            <CompassIcon
                name='creation-outline'
                size={56}
                color={changeOpacity(theme.centerChannelColor, 0.32)}
            />
            <FormattedText
                id={showArchived ? 'agents.threads_list.empty_archived_title' : 'agents.threads_list.empty_title'}
                defaultMessage={showArchived ? 'No archived chats' : 'No agent chats yet'}
                style={styles.emptyTitle}
            />
            <FormattedText
                id='agents.threads_list.empty_description'
                defaultMessage='Start a new conversation with your AI agent to see it here.'
                style={styles.emptyDescription}
            />
            {!showArchived && !composerOpen && (
                <Pressable
                    onPress={() => setComposerOpen(true)}
                    style={({pressed}) => [styles.primaryButton, pressed && {opacity: 0.72}]}
                    testID='agent_threads_list.empty_start_button'
                >
                    <CompassIcon
                        name='plus'
                        size={16}
                        color={theme.buttonColor}
                    />
                    <Text style={styles.primaryButtonText}>
                        {intl.formatMessage({id: 'agents.home_section.new_chat', defaultMessage: 'New agent chat'})}
                    </Text>
                </Pressable>
            )}
        </View>
    ), [composerOpen, intl, showArchived, styles, theme]);

    const renderComposerBody = () => {
        if (!isProvidersReady && eligibleProviders.length === 0) {
            return (
                <View
                    style={styles.providersLoadingRow}
                    testID='agent_threads_list.providers_loading'
                >
                    <ActivityIndicator
                        size='small'
                        color={theme.buttonBg}
                    />
                    <Text style={styles.connectProviderText}>
                        {intl.formatMessage({
                            id: 'agents.threads_list.loading_providers',
                            defaultMessage: 'Checking available providers…',
                        })}
                    </Text>
                </View>
            );
        }

        if (eligibleProviders.length === 0) {
            const showRetry = Boolean(providersError && !providersLoaded);
            return (
                <View
                    style={styles.connectProviderBox}
                    testID='agent_threads_list.connect_provider_cta'
                >
                    <Text style={styles.connectProviderText}>
                        {showRetry ? providersError : intl.formatMessage({
                            id: 'agents.threads_list.connect_provider_description',
                            defaultMessage: 'Connect a provider in Agent Settings to start a new chat.',
                        })}
                    </Text>
                    <View style={styles.composerActions}>
                        <Pressable
                            onPress={() => setComposerOpen(false)}
                            style={({pressed}) => [styles.secondaryButton, pressed && {opacity: 0.72}]}
                        >
                            <Text style={styles.secondaryButtonText}>
                                {intl.formatMessage({id: 'mobile.post.cancel', defaultMessage: 'Cancel'})}
                            </Text>
                        </Pressable>
                        {showRetry ? (
                            <Pressable
                                onPress={handleRetryProviders}
                                style={({pressed}) => [styles.primaryButton, pressed && {opacity: 0.72}]}
                                testID='agent_threads_list.retry_providers_button'
                            >
                                <Text style={styles.primaryButtonText}>
                                    {intl.formatMessage({
                                        id: 'agents.threads_list.retry_providers',
                                        defaultMessage: 'Retry',
                                    })}
                                </Text>
                            </Pressable>
                        ) : (
                            <Pressable
                                onPress={() => goToAgentEnvironment({tab: 'providers'})}
                                style={({pressed}) => [styles.primaryButton, pressed && {opacity: 0.72}]}
                                testID='agent_threads_list.connect_provider_button'
                            >
                                <Text style={styles.primaryButtonText}>
                                    {intl.formatMessage({
                                        id: 'agents.threads_list.connect_provider',
                                        defaultMessage: 'Connect a provider',
                                    })}
                                </Text>
                            </Pressable>
                        )}
                    </View>
                </View>
            );
        }

        return (
            <>
                <View style={styles.providerRow}>
                    {eligibleProviders.map((provider) => {
                        const selected = effectiveDriver === provider.driver_kind;
                        return (
                            <Pressable
                                key={provider.id || provider.driver_kind}
                                onPress={() => setSelectedDriver(provider.driver_kind)}
                                style={[styles.providerChip, selected && styles.providerChipSelected]}
                                testID={`agent_threads_list.driver.${provider.driver_kind}`}
                            >
                                <AgentProviderIcon
                                    driverKind={provider.driver_kind}
                                    size={16}
                                    color={selected ? theme.buttonBg : changeOpacity(theme.centerChannelColor, 0.78)}
                                />
                                <Text style={[styles.providerChipText, selected && styles.providerChipTextSelected]}>
                                    {formatDriverLabel(provider.driver_kind)}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
                <TextInput
                    value={prompt}
                    onChangeText={setPrompt}
                    placeholder={intl.formatMessage({
                        id: 'agents.threads_list.prompt_placeholder',
                        defaultMessage: 'Ask your agent anything...',
                    })}
                    placeholderTextColor={changeOpacity(theme.centerChannelColor, 0.48)}
                    multiline={true}
                    style={styles.promptInput}
                    testID='agent_threads_list.prompt_input'
                />
                <View style={styles.composerActions}>
                    <Pressable
                        onPress={() => setComposerOpen(false)}
                        style={({pressed}) => [styles.secondaryButton, pressed && {opacity: 0.72}]}
                    >
                        <Text style={styles.secondaryButtonText}>
                            {intl.formatMessage({id: 'mobile.post.cancel', defaultMessage: 'Cancel'})}
                        </Text>
                    </Pressable>
                    <Pressable
                        onPress={handleCreateChat}
                        disabled={!prompt.trim() || creating || !effectiveDriver}
                        style={({pressed}) => [
                            styles.primaryButton,
                            (!prompt.trim() || creating || !effectiveDriver) && styles.primaryButtonDisabled,
                            pressed && {opacity: 0.72},
                        ]}
                        testID='agent_threads_list.start_chat_button'
                    >
                        {creating ? (
                            <ActivityIndicator
                                size='small'
                                color={theme.buttonColor}
                            />
                        ) : (
                            <Text style={styles.primaryButtonText}>
                                {intl.formatMessage({id: 'agents.threads_list.start_chat', defaultMessage: 'Start chat'})}
                            </Text>
                        )}
                    </Pressable>
                </View>
            </>
        );
    };

    return (
        <KeyboardAvoidingView
            style={styles.container}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
            <View style={[styles.headerContainer, {paddingTop: insets.top}]}>
                <View style={styles.headerContent}>
                    <View style={styles.headerLeft}>
                        <Pressable
                            onPress={exit}
                            style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                            testID='agent_threads_list.back_button'
                        >
                            <CompassIcon
                                name={Platform.select({android: 'arrow-left', ios: 'arrow-back-ios'})!}
                                size={20}
                                color={changeOpacity(theme.sidebarText, 0.72)}
                            />
                        </Pressable>
                    </View>
                    <View style={styles.headerCenter}>
                        <FormattedText
                            id='agents.home_section.title'
                            defaultMessage='Agents'
                            style={styles.headerTitle}
                        />
                    </View>
                    <View style={styles.headerRight}>
                        <Pressable
                            onPress={() => goToAgentEnvironment()}
                            style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                            accessibilityLabel={intl.formatMessage({id: 'agents.threads_list.workspace_settings', defaultMessage: 'Workspace settings'})}
                            testID='agent_threads_list.settings_button'
                        >
                            <CompassIcon
                                name='cog-outline'
                                size={20}
                                color={changeOpacity(theme.sidebarText, 0.78)}
                            />
                        </Pressable>
                        <Pressable
                            onPress={() => setComposerOpen((prev) => !prev)}
                            style={({pressed}) => [styles.headerIconButton, pressed && {opacity: 0.72}]}
                            accessibilityLabel={intl.formatMessage({id: 'agents.home_section.new_chat', defaultMessage: 'New agent chat'})}
                            testID='agent_threads_list.new_chat_button'
                        >
                            <CompassIcon
                                name={composerOpen ? 'close' : 'plus'}
                                size={22}
                                color={theme.sidebarText}
                            />
                        </Pressable>
                    </View>
                </View>
            </View>

            <View style={styles.mainContent}>
                <View style={styles.filterBar}>
                    <Pressable
                        onPress={() => setShowArchived(false)}
                        style={[styles.filterChip, !showArchived && styles.filterChipActive]}
                        testID='agent_threads_list.filter.active'
                    >
                        <Text style={[styles.filterChipText, !showArchived && styles.filterChipTextActive]}>
                            {intl.formatMessage({id: 'agents.threads_list.filter.active', defaultMessage: 'Active'})}
                        </Text>
                    </Pressable>
                    <Pressable
                        onPress={() => setShowArchived(true)}
                        style={[styles.filterChip, showArchived && styles.filterChipActive]}
                        testID='agent_threads_list.filter.archived'
                    >
                        <Text style={[styles.filterChipText, showArchived && styles.filterChipTextActive]}>
                            {intl.formatMessage({id: 'agents.threads_list.filter.archived', defaultMessage: 'Archived'})}
                        </Text>
                    </Pressable>
                </View>

                {Boolean(errorMessage) && (
                    <View style={styles.errorBanner}>
                        <Text style={styles.errorBannerText}>{errorMessage}</Text>
                    </View>
                )}

                {composerOpen && (
                    <View
                        style={styles.composerCard}
                        testID='agent_threads_list.new_chat_composer'
                    >
                        <View style={styles.composerHeader}>
                            <Text style={styles.composerTitle}>
                                {intl.formatMessage({id: 'agents.home_section.new_chat', defaultMessage: 'New agent chat'})}
                            </Text>
                        </View>
                        {renderComposerBody()}
                    </View>
                )}

                {loading && threads.length === 0 ? (
                    <Loading
                        containerStyle={styles.loadingContainer}
                        size='large'
                        color={theme.buttonBg}
                    />
                ) : (
                    <FlashList
                        data={threads}
                        renderItem={renderItem}
                        ListEmptyComponent={renderEmptyState}
                        refreshControl={
                            <RefreshControl
                                refreshing={refreshing}
                                onRefresh={handleRefresh}
                                colors={[theme.buttonBg]}
                                tintColor={theme.buttonBg}
                            />
                        }
                        testID='agent_threads_list.flat_list'
                    />
                )}
            </View>
        </KeyboardAvoidingView>
    );
};

export default HarnessThreadsListView;
