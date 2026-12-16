// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {useIntl} from 'react-intl';
import {Pressable, Text, View} from 'react-native';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {fetchHarnessThreads} from '@agents/actions/remote/harness';
import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import {goToAgentThreadsList} from '@agents/screens/navigation';
import {isTerminalRun, useHarnessState} from '@agents/store/harness_store';
import {activityMessages, getThreadActivity, needsAttention} from '@agents/thread_activity';
import {ROW_HEIGHT} from '@components/channel_item/channel_item';
import CompassIcon from '@components/compass_icon';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import type {AgentThread} from '@agents/types';

const MAX_VISIBLE_THREADS = 6;

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    section: {
        marginTop: 4,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 12,
        paddingLeft: 18,
        paddingRight: 12,
        paddingVertical: 6,
    },
    headerToggle: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        minHeight: 44,
    },
    chevron: {
        marginRight: 2,
        color: changeOpacity(theme.sidebarText, 0.64),
    },
    heading: {
        color: changeOpacity(theme.sidebarText, 0.64),
        textTransform: 'uppercase',
        ...golosTypography('Heading', 75),
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    headerActionButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 6,
    },
    headerActionIcon: {
        color: changeOpacity(theme.sidebarText, 0.72),
    },
    threadRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: ROW_HEIGHT,
        paddingHorizontal: 18,
        gap: 12,
    },
    threadIconWrap: {
        width: 22,
        alignItems: 'center',
        justifyContent: 'center',
    },
    threadIcon: {
        color: changeOpacity(theme.sidebarText, 0.56),
    },
    statusDot: {
        position: 'absolute',
        right: -1,
        bottom: -1,
        width: 9,
        height: 9,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: theme.sidebarBg,
        backgroundColor: theme.onlineIndicator,
    },
    attentionDot: {
        backgroundColor: theme.awayIndicator,
    },
    threadTitle: {
        flex: 1,
        color: changeOpacity(theme.sidebarText, 0.8),
        ...golosTypography('Body', 200),
    },
    driverLabel: {
        maxWidth: '42%',
        color: changeOpacity(theme.sidebarText, 0.72),
        ...golosTypography('Body', 50),
    },
    allRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: 18,
        gap: 12,
    },
    allText: {
        color: changeOpacity(theme.sidebarText, 0.64),
        ...golosTypography('Body', 100),
    },
}));

const HarnessAgentsSection = () => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const styles = getStyleSheet(theme);
    const {threadsById, runDetailsByRunId, runtimeRequestsById, providers} = useHarnessState(serverUrl);
    const [collapsed, setCollapsed] = useState(false);

    const activity = useMemo(() => getThreadActivity(runDetailsByRunId, runtimeRequestsById), [runDetailsByRunId, runtimeRequestsById]);

    useEffect(() => {
        if (!serverUrl) {
            return;
        }
        fetchHarnessThreads(serverUrl, false).catch(() => undefined);
    }, [serverUrl]);

    const activeThreads = useMemo(() => {
        return Object.values(threadsById).
            filter((t) => Boolean(t?.id) && !t.delete_at && t.archived_at === 0 && Boolean(t.root_post_id)).
            sort((a, b) => {
                const priority = Number(needsAttention(activity.get(b.id))) - Number(needsAttention(activity.get(a.id)));
                return priority || (b.update_at || b.create_at) - (a.update_at || a.create_at);
            });
    }, [threadsById, activity]);

    const visibleThreads = useMemo(
        () => activeThreads.slice(0, MAX_VISIBLE_THREADS),
        [activeThreads],
    );

    const toggleCollapse = useCallback(() => {
        setCollapsed((prev) => !prev);
    }, []);

    const handleOpenAll = usePreventDoubleTap(useCallback(() => {
        goToAgentThreadsList();
    }, []));

    const handleNewChat = usePreventDoubleTap(useCallback(() => {
        goToAgentThreadsList({openComposer: true});
    }, []));

    const handleOpenThread = usePreventDoubleTap(useCallback((thread: AgentThread) => {
        if (thread.root_post_id) {
            fetchAndSwitchToThread(serverUrl, thread.root_post_id, false);
        }
    }, [serverUrl]));

    return (
        <View
            style={styles.section}
            testID='channel_list.harness_agents.section'
        >
            <View style={styles.headerRow}>
                <Pressable
                    accessibilityRole='button'
                    accessibilityState={{expanded: !collapsed}}
                    onPress={toggleCollapse}
                    style={({pressed}) => [styles.headerToggle, pressed && {opacity: 0.72}]}
                    testID='channel_list.harness_agents.header'
                >
                    <CompassIcon
                        name={collapsed ? 'chevron-right' : 'chevron-down'}
                        size={20}
                        style={styles.chevron}
                    />
                    <Text style={styles.heading}>
                        {intl.formatMessage({id: 'agents.home_section.title', defaultMessage: 'Agents'})}
                    </Text>
                </Pressable>
                <View style={styles.headerActions}>
                    <Pressable
                        accessibilityRole='button'
                        onPress={handleOpenAll}
                        style={({pressed}) => [styles.headerActionButton, pressed && {opacity: 0.72}]}
                        accessibilityLabel={intl.formatMessage({id: 'agents.home_section.view_all', defaultMessage: 'All agent chats'})}
                        testID='channel_list.harness_agents.all_button'
                    >
                        <CompassIcon
                            name='format-list-bulleted'
                            size={18}
                            style={styles.headerActionIcon}
                        />
                    </Pressable>
                    <Pressable
                        accessibilityRole='button'
                        onPress={handleNewChat}
                        style={({pressed}) => [styles.headerActionButton, pressed && {opacity: 0.72}]}
                        accessibilityLabel={intl.formatMessage({id: 'agents.home_section.new_chat', defaultMessage: 'New agent chat'})}
                        testID='channel_list.harness_agents.new_chat_button'
                    >
                        <CompassIcon
                            name='plus'
                            size={20}
                            style={styles.headerActionIcon}
                        />
                    </Pressable>
                </View>
            </View>

            {!collapsed && (
                <>
                    {visibleThreads.length === 0 ? (
                        <Pressable
                            accessibilityRole='button'
                            onPress={handleNewChat}
                            style={({pressed}) => [styles.threadRow, pressed && {opacity: 0.72}]}
                            testID='channel_list.harness_agents.empty_new_chat'
                        >
                            <View style={styles.threadIconWrap}>
                                <CompassIcon
                                    name='creation-outline'
                                    size={20}
                                    style={styles.threadIcon}
                                />
                            </View>
                            <Text
                                style={styles.threadTitle}
                                numberOfLines={1}
                            >
                                {intl.formatMessage({id: 'agents.home_section.new_chat', defaultMessage: 'New agent chat'})}
                            </Text>
                        </Pressable>
                    ) : (
                        visibleThreads.map((thread) => {
                            const status = activity.get(thread.id);
                            const isNeedsInput = needsAttention(status);
                            const isRunning = status && !isTerminalRun(status) && !isNeedsInput;
                            const provider = providers.find((p) => p.id === thread.provider_instance_id);
                            const driverLabel = provider?.display_name || formatDriverLabel(thread.driver_kind);
                            const subtitle = status && status !== 'completed' ? intl.formatMessage(activityMessages[status]) : driverLabel;
                            const title = thread.title?.trim() || intl.formatMessage({
                                id: 'agents.threads_list.untitled',
                                defaultMessage: 'New agent chat',
                            });

                            return (
                                <Pressable
                                    key={thread.id}
                                    accessibilityLabel={`${title}, ${subtitle}`}
                                    accessibilityRole='button'
                                    onPress={() => handleOpenThread(thread)}
                                    style={({pressed}) => [styles.threadRow, pressed && {opacity: 0.72}]}
                                    testID={`channel_list.harness_agents.thread.${thread.id}`}
                                >
                                    <View style={styles.threadIconWrap}>
                                        <AgentProviderIcon
                                            driverKind={thread.driver_kind}
                                            size={18}
                                            color={changeOpacity(theme.sidebarText, 0.72)}
                                        />
                                        {(isNeedsInput || isRunning) && (
                                            <View style={[styles.statusDot, isNeedsInput && styles.attentionDot]}/>
                                        )}
                                    </View>
                                    <Text
                                        style={styles.threadTitle}
                                        numberOfLines={1}
                                        ellipsizeMode='tail'
                                    >
                                        {title}
                                    </Text>
                                    {Boolean(subtitle) && (
                                        <Text
                                            style={styles.driverLabel}
                                            numberOfLines={1}
                                        >
                                            {subtitle}
                                        </Text>
                                    )}
                                </Pressable>
                            );
                        })
                    )}

                    {activeThreads.length > MAX_VISIBLE_THREADS && (
                        <Pressable
                            accessibilityRole='button'
                            onPress={handleOpenAll}
                            style={({pressed}) => [styles.allRow, pressed && {opacity: 0.72}]}
                            testID='channel_list.harness_agents.see_all'
                        >
                            <View style={styles.threadIconWrap}>
                                <CompassIcon
                                    name='dots-horizontal'
                                    size={18}
                                    style={styles.threadIcon}
                                />
                            </View>
                            <Text style={styles.allText}>
                                {intl.formatMessage(
                                    {id: 'agents.home_section.see_all_count', defaultMessage: 'All agent chats ({count})'},
                                    {count: activeThreads.length},
                                )}
                            </Text>
                        </Pressable>
                    )}
                </>
            )}
        </View>
    );
};

export default React.memo(HarnessAgentsSection);
