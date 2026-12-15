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
import {consumePendingOpenAgentComposer, goToAgentEnvironment} from '@agents/screens/navigation';
import {useHarnessState} from '@agents/store/harness_store';
import CompassIcon from '@components/compass_icon';
import Loading from '@components/loading';
import {Screens} from '@constants';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import {navigateBack} from '@screens/navigation';
import {getFullErrorMessage} from '@utils/errors';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import HarnessComposer from './harness_composer';
import HarnessThreadRow from './harness_thread_row';

import type {AgentRun, AgentThread} from '@agents/types';

const messages = defineMessages({
    title: {id: 'agents.chat.title', defaultMessage: 'Agents'},
    back: {id: 'generic.back', defaultMessage: 'Back'},
    settings: {id: 'account.settings', defaultMessage: 'Settings'},
    active: {id: 'agents.harness.threads.active', defaultMessage: 'Active'},
    archived: {id: 'agents.harness.threads.archived_tab', defaultMessage: 'Archived'},
    newChat: {id: 'agents.threads_list.new_chat', defaultMessage: 'New chat'},
    empty: {id: 'agents.threads_list.empty_title', defaultMessage: 'No conversations yet'},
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
        ...typography('Body', 200, 'SemiBold'),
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
        minHeight: 36,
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
        ...typography('Body', 75, 'SemiBold'),
    },
    selectedLabel: {
        color: theme.centerChannelColor,
    },
    newChat: {
        position: 'absolute',
        right: 16,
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
        ...typography('Body', 100, 'SemiBold'),
    },
    pressed: {
        opacity: 0.75,
    },
    error: {
        margin: 16,
        color: theme.errorTextColor,
        ...typography('Body', 100),
    },
    empty: {
        alignItems: 'center',
        paddingTop: 96,
        paddingHorizontal: 16,
        gap: 12,
    },
    emptyText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        textAlign: 'center',
        ...typography('Body', 200),
    },
    loading: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));

type Props = {
    initialOpenComposer?: boolean;
};

const HarnessThreadsListView = ({initialOpenComposer = false}: Props) => {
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
    const [archived, setArchived] = useState(false);
    const {threadsById, runDetailsByRunId} = useHarnessState(serverUrl);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState<string>();
    const [loadError, setLoadError] = useState<string>();
    const focused = useRef(false);
    const opening = useRef<AbortController | null>(null);
    const pending = useRef(new Set<string>());

    const threads = useMemo(() => Object.values(threadsById).
        filter((t) => t.root_post_id && !t.delete_at && (t.archived_at > 0) === archived).
        sort((a, b) => (b.update_at || b.create_at) - (a.update_at || a.create_at)), [threadsById, archived]);

    const latestRuns = useMemo(() => {
        const runs = new Map<string, AgentRun>();
        for (const {run} of Object.values(runDetailsByRunId)) {
            const previous = runs.get(run.agent_thread_id);
            if (!previous || previous.create_at < run.create_at) {
                runs.set(run.agent_thread_id, run);
            }
        }
        return runs;
    }, [runDetailsByRunId]);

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
            status={latestRuns.get(item.id)?.status}
            onOpen={openThread}
            onArchive={toggleArchive}
        />
    ), [latestRuns, openThread, toggleArchive]);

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
                onBack={exit}
                onCreated={onCreated}
            />
        );
    }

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
                <Text style={styles.headerTitle}>{intl.formatMessage(messages.title)}</Text>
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
                                <CompassIcon
                                    name={archived ? 'archive-outline' : 'creation-outline'}
                                    size={44}
                                    color={changeOpacity(theme.centerChannelColor, 0.48)}
                                />
                                <Text style={styles.emptyText}>
                                    {intl.formatMessage(archived ? messages.emptyArchive : messages.empty)}
                                </Text>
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
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage(messages.newChat)}
                    onPress={() => {
                        if (!opening.current) {
                            setScreen('new');
                        }
                    }}
                    style={({pressed}) => [styles.newChat, {bottom: insets.bottom + 16}, pressed && styles.pressed]}
                    testID='agent_threads_list.new_chat_button'
                >
                    <CompassIcon
                        name='plus'
                        size={22}
                        color={theme.buttonColor}
                    />
                    <Text style={styles.newChatText}>{intl.formatMessage(messages.newChat)}</Text>
                </Pressable>
            </View>
        </View>
    );
};

export default HarnessThreadsListView;
