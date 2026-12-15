// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {useIntl} from 'react-intl';
import {Pressable, Text, View} from 'react-native';

import {fetchAndSwitchToThread} from '@actions/remote/thread';
import {fetchHarnessThreads} from '@agents/actions/remote/harness';
import AgentProviderIcon from '@agents/components/agent_provider_icon';
import {goToAgentThreadsList} from '@agents/screens/navigation';
import {useHarnessState} from '@agents/store/harness_store';
import {ROW_HEIGHT} from '@components/channel_item/channel_item';
import CompassIcon from '@components/compass_icon';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {usePreventDoubleTap} from '@hooks/utils';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentThread} from '@agents/types';

const MAX_VISIBLE_THREADS = 6;

const ACTIVE_THREAD_STATUSES = new Set<string>([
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
            return '';
    }
}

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
        minHeight: 32,
    },
    chevron: {
        marginRight: 2,
        color: changeOpacity(theme.sidebarText, 0.64),
    },
    heading: {
        color: changeOpacity(theme.sidebarText, 0.64),
        textTransform: 'uppercase',
        ...typography('Heading', 75),
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    headerActionButton: {
        width: 34,
        height: 32,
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
        ...typography('Body', 200),
    },
    driverLabel: {
        color: changeOpacity(theme.sidebarText, 0.48),
        ...typography('Body', 50),
    },
    allRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 38,
        paddingHorizontal: 18,
        gap: 12,
    },
    allText: {
        color: changeOpacity(theme.sidebarText, 0.64),
        ...typography('Body', 100),
    },
}));

const HarnessAgentsSection = () => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const styles = getStyleSheet(theme);
    const {threadsById, runDetailsByRunId} = useHarnessState(serverUrl);
    const [collapsed, setCollapsed] = useState(false);

    const activeStatusByThreadId = useMemo(() => {
        const map: Record<string, string> = {};
        for (const detail of Object.values(runDetailsByRunId)) {
            const run = detail?.run;
            if (!run?.agent_thread_id) {
                continue;
            }
            const status = (run.status || '').toLowerCase();
            if (ACTIVE_THREAD_STATUSES.has(status)) {
                map[run.agent_thread_id] = status;
            }
        }
        return map;
    }, [runDetailsByRunId]);

    useEffect(() => {
        if (!serverUrl) {
            return;
        }
        fetchHarnessThreads(serverUrl, false).catch(() => undefined);
    }, [serverUrl]);

    const activeThreads = useMemo(() => {
        return Object.values(threadsById).
            filter((t) => Boolean(t?.id) && t.archived_at === 0 && Boolean(t.root_post_id)).
            sort((a, b) => (b.update_at || b.create_at) - (a.update_at || a.create_at));
    }, [threadsById]);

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
                            const status = activeStatusByThreadId[thread.id] || '';
                            const isNeedsInput = status === 'waiting_approval' || status === 'waiting_input';
                            const isRunning = ACTIVE_THREAD_STATUSES.has(status) && !isNeedsInput;
                            const driverLabel = formatDriverLabel(thread.driver_kind);
                            const title = thread.title?.trim() || intl.formatMessage({
                                id: 'agents.threads_list.untitled',
                                defaultMessage: 'New agent chat',
                            });

                            return (
                                <Pressable
                                    key={thread.id}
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
                                    {Boolean(driverLabel) && (
                                        <Text
                                            style={styles.driverLabel}
                                            numberOfLines={1}
                                        >
                                            {driverLabel}
                                        </Text>
                                    )}
                                </Pressable>
                            );
                        })
                    )}

                    {activeThreads.length > MAX_VISIBLE_THREADS && (
                        <Pressable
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
