// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {FlashList, type ListRenderItem} from '@shopify/flash-list';
import {useFocusEffect, useLocalSearchParams} from 'expo-router';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {Platform, Pressable, RefreshControl, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {archiveHarnessThread, fetchHarnessThreads, unarchiveHarnessThread} from '@agents/actions/remote/harness';
import useAgentStatusBar from '@agents/hooks/use_agent_status_bar';
import {consumePendingOpenAgentComposer, goToAgentEnvironment} from '@agents/screens/navigation';
import harnessStore, {useHarnessState} from '@agents/store/harness_store';
import {getThreadActivity, needsAttention} from '@agents/thread_activity';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import Loading from '@components/loading';
import {Screens} from '@constants';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {navigateBack} from '@screens/navigation';
import {getFullErrorMessage} from '@utils/errors';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import HarnessComposer from './harness_composer';
import HarnessThreadRow from './harness_thread_row';

import type {AgentThread} from '@agents/types';

const messages = defineMessages({
    title: {id: 'agents.chat.title', defaultMessage: 'Agents'},
    back: {id: 'generic.back', defaultMessage: 'Back'},
    settings: {id: 'account.settings', defaultMessage: 'Settings'},
    active: {id: 'agents.harness.threads.active', defaultMessage: 'Active'},
    archived: {id: 'agents.harness.threads.archived_tab', defaultMessage: 'Archived'},
    newChat: {id: 'agents.threads_list.new_chat', defaultMessage: 'New chat'},
    resume: {id: 'agents.inbox.resume', defaultMessage: 'Continue draft'},
    retry: {id: 'agents.threads_list.retry_providers', defaultMessage: 'Retry'},
    empty: {id: 'agents.inbox.welcome', defaultMessage: 'What can agents help with?'},
    emptyHint: {id: 'agents.inbox.welcome_hint', defaultMessage: 'Check payments, summarize a meeting or plan your next posts. Start a chat to describe your task and provide the source material.'},
    history: {id: 'agents.inbox.history', defaultMessage: 'Your tasks and answers will appear here.'},
    emptyArchive: {id: 'agents.threads_list.empty_archived_title', defaultMessage: 'No archived chats'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.sidebarBg,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 52,
        paddingHorizontal: 8,
    },
    headerButton: {
        width: 44,
        height: 44,
        justifyContent: 'center',
        alignItems: 'center',
    },
    headerTitle: {
        flex: 1,
        textAlign: 'center',
        color: theme.sidebarText,
        ...golosTypography('Body', 200, 'SemiBold'),
    },
    content: {
        flex: 1,
        backgroundColor: theme.centerChannelBg,
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
        overflow: 'hidden',
    },
    segments: {
        flexDirection: 'row',
        marginHorizontal: 16,
        marginTop: 12,
        marginBottom: 4,
        padding: 3,
        borderRadius: 12,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
    },
    segment: {
        flex: 1,
        minHeight: 44,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 9,
        paddingHorizontal: 4,
    },
    selected: {
        backgroundColor: theme.centerChannelBg,
    },
    label: {
        color: changeOpacity(theme.centerChannelColor, 0.68),
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    selectedLabel: {
        color: theme.centerChannelColor,
    },
    floating: {
        position: 'absolute',
        right: 16,
    },
    newChat: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 20,
        minHeight: 52,
        borderRadius: 26,
        backgroundColor: theme.buttonBg,
        elevation: 4,
        shadowColor: theme.centerChannelColor,
        shadowOpacity: 0.14,
        shadowRadius: 8,
        shadowOffset: {width: 0, height: 3},
    },
    newChatText: {
        color: theme.buttonColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    pressed: {
        opacity: 0.75,
    },
    error: {
        margin: 16,
        color: theme.errorTextColor,
        ...golosTypography('Body', 100),
    },
    empty: {
        alignItems: 'center',
        maxWidth: 460,
        alignSelf: 'center',
        paddingTop: 72,
        paddingHorizontal: 24,
        gap: 16,
    },
    illustration: {
        width: 64,
        height: 64,
        borderRadius: 24,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: changeOpacity(theme.buttonBg, 0.08),
    },
    heading: {
        color: theme.centerChannelColor,
        textAlign: 'center',
        ...golosTypography('Heading', 400, 'SemiBold'),
    },
    retry: {
        minHeight: 44,
        justifyContent: 'center',
        alignItems: 'center',
    },
    retryLabel: {
        color: theme.linkColor,
        ...golosTypography('Body', 100, 'SemiBold'),
    },
    emptyText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        textAlign: 'center',
        ...golosTypography('Body', 100),
    },
    loading: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));

type Props = {
    initialOpenComposer?: boolean;
    defaultRuntimeMode?: string;
};

const HarnessThreadsListView = ({initialOpenComposer = false, defaultRuntimeMode}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const insets = useSafeAreaInsets();
    const styles = getStyleSheet(theme);
    const params = useLocalSearchParams<{openComposer?: string | string[]}>();
    const [screen, setScreen] = useState<'direct' | 'new' | 'list'>(() => {
        const param = Array.isArray(params.openComposer) ? params.openComposer[0] : params.openComposer;
        const direct = consumePendingOpenAgentComposer() || initialOpenComposer || param === '1' || param === 'true';
        return direct ? 'direct' : 'list';
    });
    const composing = screen !== 'list';
    useAgentStatusBar(composing ? theme.centerChannelBg : theme.sidebarBg);
    const [archived, setArchived] = useState(false);
    const {threadsById, runDetailsByRunId, runtimeRequestsById, providers} = useHarnessState(serverUrl);
    const [hasDraft, setHasDraft] = useState(false);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState<string>();
    const [loadError, setLoadError] = useState<string>();
    const focused = useRef(false);
    const opening = useRef<AbortController | null>(null);
    const pending = useRef(new Set<string>());

    useEffect(() => {
        if (composing) {
            return undefined;
        }
        const subscription = harnessStore.getChatDraft(serverUrl).subscribe((draft) => {
            setHasDraft(Boolean(!draft.sending && (draft.prompt.trim() || draft.files?.length || draft.title || draft.cwd)));
        });
        return () => subscription.unsubscribe();
    }, [composing, serverUrl]);

    const activity = useMemo(() => getThreadActivity(runDetailsByRunId, runtimeRequestsById), [runDetailsByRunId, runtimeRequestsById]);
    const threads = useMemo(() => Object.values(threadsById).
        filter((t) => t.root_post_id && !t.delete_at && (t.archived_at > 0) === archived).
        sort((a, b) => {
            if (!archived) {
                const priority = Number(needsAttention(activity.get(b.id))) - Number(needsAttention(activity.get(a.id)));
                if (priority) {
                    return priority;
                }
            }
            return (b.update_at || b.create_at) - (a.update_at || a.create_at);
        }), [threadsById, archived, activity]);

    const requestId = useRef(0);
    const refresh = useCallback(async () => {
        const id = ++requestId.current;
        const result = await fetchHarnessThreads(serverUrl, archived);
        if (id !== requestId.current) {
            return;
        }
        setLoadError(result.error);
        setLoading(false);
        setRefreshing(false);
    }, [serverUrl, archived]);

    useEffect(() => {
        if (!composing) {
            refresh();
        }
    }, [composing, refresh]);

    const cancelOpening = useCallback(() => {
        if (opening.current) {
            opening.current.abort();
            opening.current = null;

            // A saved chat belongs in the inbox when returning from a pushed screen.
            setScreen('list');
        }
    }, []);

    useFocusEffect(useCallback(() => {
        focused.current = true;
        return () => {
            focused.current = false;
            cancelOpening();
        };
    }, [cancelOpening]));

    const exit = useCallback(() => {
        cancelOpening();
        if (screen === 'new') {
            setScreen('list');
        } else {
            focused.current = false;
            navigateBack();
        }
    }, [cancelOpening, screen]);
    useAndroidHardwareBackHandler(Screens.AGENT_THREADS_LIST, exit);

    const openThread = useCallback(async (thread: AgentThread) => {
        if (opening.current) {
            return;
        }

        const controller = new AbortController();
        opening.current = controller;
        setError(undefined);
        let failure: string | undefined;
        try {
            const result = await fetchAndSwitchToThread(serverUrl, thread.root_post_id, false, undefined, controller.signal);
            failure = result.error;
        } catch (e) {
            failure = getFullErrorMessage(e);
        }

        if (opening.current === controller) {
            opening.current = null;
            setError(failure);
            setScreen('list');
        }
    }, [serverUrl]);

    const toggleArchive = useCallback(async (thread: AgentThread) => {
        if (pending.current.has(thread.id)) {
            return;
        }
        pending.current.add(thread.id);
        const action = thread.archived_at ? unarchiveHarnessThread : archiveHarnessThread;
        const result = await action(serverUrl, thread.id);
        pending.current.delete(thread.id);
        setError(result.error);
    }, [serverUrl]);

    const renderItem: ListRenderItem<AgentThread> = useCallback(({item}) => (
        <HarnessThreadRow
            thread={item}
            providerName={providers.find((provider) => provider.id === item.provider_instance_id)?.display_name}
            status={activity.get(item.id)}
            onOpen={openThread}
            onArchive={toggleArchive}
        />
    ), [providers, activity, openThread, toggleArchive]);

    const onCreated = useCallback((thread: AgentThread) => {
        setArchived(false);
        if (focused.current) {
            openThread(thread);
        } else {
            setScreen('list');
        }
    }, [openThread]);

    if (composing) {
        return (
            <HarnessComposer
                defaultRuntimeMode={defaultRuntimeMode}
                onBack={exit}
                onCreated={onCreated}
            />
        );
    }

    const welcome = !loading && !archived && !threads.length && !loadError && !error;
    const newChat = (
        <Pressable
            accessibilityRole='button'
            accessibilityLabel={intl.formatMessage(hasDraft ? messages.resume : messages.newChat)}
            onPress={() => {
                if (!opening.current) {
                    setScreen('new');
                }
            }}
            style={({pressed}) => [styles.newChat, !welcome && styles.floating, !welcome && {bottom: insets.bottom + 16}, pressed && styles.pressed]}
            testID='agent_threads_list.new_chat_button'
        >
            <CompassIcon
                name={hasDraft ? 'pencil-outline' : 'plus'}
                size={22}
                color={theme.buttonColor}
            />
            <FormattedText
                {...(hasDraft ? messages.resume : messages.newChat)}
                style={styles.newChatText}
            />
        </Pressable>
    );

    return (
        <View style={[styles.container, {paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right}]}>
            <View style={styles.header}>
                <Pressable
                    accessibilityLabel={intl.formatMessage(messages.back)}
                    accessibilityRole='button'
                    onPress={exit}
                    style={({pressed}) => [styles.headerButton, pressed && styles.pressed]}
                    testID='agent_threads_list.back_button'
                >
                    <CompassIcon
                        name={Platform.OS === 'ios' ? 'arrow-back-ios' : 'arrow-left'}
                        size={22}
                        color={theme.sidebarText}
                    />
                </Pressable>
                <FormattedText
                    {...messages.title}
                    style={styles.headerTitle}
                />
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage(messages.settings)}
                    onPress={() => {
                        cancelOpening();
                        goToAgentEnvironment();
                    }}
                    style={({pressed}) => [styles.headerButton, pressed && styles.pressed]}
                    testID='agent_threads_list.settings_button'
                >
                    <CompassIcon
                        name='cog-outline'
                        size={22}
                        color={theme.sidebarText}
                    />
                </Pressable>
            </View>
            <View style={styles.content}>
                <View style={styles.segments}>
                    {(['active', 'archived'] as const).map((key) => {
                        const selected = archived === (key === 'archived');
                        return (
                            <Pressable
                                key={key}
                                accessibilityRole='tab'
                                accessibilityState={{selected}}
                                onPress={() => {
                                    if (!selected) {
                                        setError(undefined);
                                        setLoadError(undefined);
                                        setLoading(true);
                                        setArchived(!archived);
                                    }
                                }}
                                style={({pressed}) => [styles.segment, selected && styles.selected, pressed && styles.pressed]}
                                testID={`agent_threads_list.filter.${key}`}
                            >
                                <Text style={[styles.label, selected && styles.selectedLabel]}>
                                    {intl.formatMessage(messages[key])}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
                {Boolean(error || loadError) && <Text style={styles.error}>{error || loadError}</Text>}
                {Boolean(loadError) && (
                    <Pressable
                        accessibilityRole='button'
                        disabled={refreshing}
                        onPress={refresh}
                        style={({pressed}) => [styles.retry, pressed && styles.pressed]}
                        testID='agent_threads_list.retry'
                    >
                        <FormattedText
                            {...messages.retry}
                            style={styles.retryLabel}
                        />
                    </Pressable>
                )}
                {loading && !threads.length ? (
                    <Loading
                        containerStyle={styles.loading}
                        size='large'
                        color={theme.buttonBg}
                    />
                ) : (
                    <FlashList
                        data={threads}
                        renderItem={renderItem}
                        keyExtractor={(item) => item.id}
                        contentContainerStyle={{paddingBottom: insets.bottom + 92}}
                        ListEmptyComponent={error || loadError ? null : (
                            <View style={styles.empty}>
                                <View style={styles.illustration}>
                                    <CompassIcon
                                        name={archived ? 'archive-outline' : 'creation-outline'}
                                        size={34}
                                        color={theme.buttonBg}
                                    />
                                </View>
                                <Text
                                    accessibilityRole='header'
                                    style={styles.heading}
                                >
                                    {intl.formatMessage(archived ? messages.emptyArchive : messages.empty)}
                                </Text>
                                {welcome && (
                                    <>
                                        <FormattedText
                                            {...messages.emptyHint}
                                            style={styles.emptyText}
                                        />
                                        {newChat}
                                        <FormattedText
                                            {...messages.history}
                                            style={styles.emptyText}
                                        />
                                    </>
                                )}
                            </View>
                        )}
                        refreshControl={
                            <RefreshControl
                                refreshing={refreshing}
                                onRefresh={() => {
                                    setError(undefined);
                                    setRefreshing(true);
                                    refresh();
                                }}
                                colors={[theme.buttonBg]}
                                tintColor={theme.buttonBg}
                            />
                        }
                        testID='agent_threads_list.flat_list'
                    />
                )}
                {!welcome && newChat}
            </View>
        </View>
    );
};

export default HarnessThreadsListView;
