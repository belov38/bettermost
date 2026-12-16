// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {withDatabase, withObservables} from '@nozbe/watermelondb/react';
import React, {useRef} from 'react';
import {defineMessages, useIntl, type IntlShape} from 'react-intl';
import {Alert, Pressable, Text, View} from 'react-native';
import ReanimatedSwipeable, {type SwipeableMethods} from 'react-native-gesture-handler/ReanimatedSwipeable';
import {of as of$} from 'rxjs';
import {distinctUntilChanged, map, switchMap} from 'rxjs/operators';

import AgentProviderIcon, {formatDriverLabel} from '@agents/components/agent_provider_icon';
import {isTerminalRun} from '@agents/store/harness_store';
import {activityMessages} from '@agents/thread_activity';
import CompassIcon from '@components/compass_icon';
import {PostTypes} from '@constants/post';
import {useTheme} from '@context/theme';
import {observePost, queryNewestThreadReplies} from '@queries/servers/post';
import {isSameYear, isToday, isYesterday} from '@utils/datetime';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {getSupportedDeviceTimezone} from '@utils/timezone';

import type {AgentRunStatus, AgentThread} from '@agents/types';
import type {WithDatabaseArgs} from '@typings/database/database';

type Props = {
    thread: AgentThread;
    providerName?: string;
    status?: AgentRunStatus;
    onOpen: (thread: AgentThread) => void;
    onArchive: (thread: AgentThread) => void;
};

const messages = defineMessages({
    confirmArchive: {id: 'agents.inbox.confirm_archive', defaultMessage: 'Stop the task and archive this chat?'},
    archiveHint: {id: 'agents.inbox.archive_hint', defaultMessage: 'The current task and any queued requests will stop. You can restore the chat later.'},
    stopArchive: {id: 'agents.inbox.stop_archive', defaultMessage: 'Stop and archive'},
    cancel: {id: 'mobile.post.cancel', defaultMessage: 'Cancel'},
    archive: {id: 'agents.harness.threads.archive', defaultMessage: 'Archive'},
    restore: {id: 'agents.harness.threads.unarchive', defaultMessage: 'Restore'},
    untitled: {id: 'agents.threads_list.untitled', defaultMessage: 'New agent chat'},
    yesterday: {id: 'date_separator.yesterday', defaultMessage: 'Yesterday'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        gap: 12,
        backgroundColor: theme.centerChannelBg,
    },
    pressed: {
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.06),
    },
    avatar: {
        width: 44,
        height: 44,
        borderRadius: 22,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.07),
        alignItems: 'center',
        justifyContent: 'center',
    },
    body: {
        flex: 1,
        paddingVertical: 14,
        gap: 2,
        borderBottomColor: changeOpacity(theme.centerChannelColor, 0.08),
        borderBottomWidth: 1,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    title: {
        flex: 1,
        color: theme.centerChannelColor,
        ...golosTypography('Body', 200, 'SemiBold'),
    },
    time: {
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...golosTypography('Body', 75),
    },
    preview: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...golosTypography('Body', 100),
    },
    status: {
        color: theme.linkColor,
    },
    actionPressed: {
        opacity: 0.72,
    },
    action: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 16,
        minWidth: 88,
        gap: 4,
        backgroundColor: theme.buttonBg,
    },
    actionText: {
        color: theme.buttonColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
}));

function formatTimestamp(intl: IntlShape, timestamp: number) {
    const date = new Date(timestamp);
    const timeZone = getSupportedDeviceTimezone();
    if (isToday(date)) {
        return intl.formatTime(date, {timeZone, hour: 'numeric', minute: '2-digit'});
    }
    if (isYesterday(date)) {
        return intl.formatMessage(messages.yesterday);
    }
    return intl.formatDate(date, isSameYear(date) ? {timeZone, month: 'short', day: 'numeric'} : {timeZone, dateStyle: 'short'});
}

const enhancePreview = withObservables(['rootId'], ({database, rootId}: WithDatabaseArgs & {rootId: string}) => ({
    message: queryNewestThreadReplies(database, rootId, 1).observeWithColumns(['message']).pipe(
        switchMap(([reply]) => (reply ? of$(reply) : observePost(database, rootId))),
        map((post) => {
            if (!post || post.deleteAt || post.type === PostTypes.BURN_ON_READ || post.props?.harness_synthetic_root) {
                return '';
            }
            return post.message.trim().slice(0, 200).replace(/\s+/g, ' ');
        }),
        distinctUntilChanged(),
    ),
}));

const Preview = withDatabase(enhancePreview(({message}: {message: string}) => (
    message ? <Text>{` · ${message}`}</Text> : null
)));

const HarnessThreadRow = ({thread, providerName, status, onOpen, onArchive}: Props) => {
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const intl = useIntl();
    const archived = thread.archived_at > 0;
    const actionLabel = intl.formatMessage(archived ? messages.restore : messages.archive);
    const timestamp = thread.update_at || thread.create_at;
    const statusMessage = !archived && status && status !== 'completed' && activityMessages[status];
    const swipeable = useRef<SwipeableMethods>(null);

    const handleArchive = () => {
        swipeable.current?.close();
        if (!archived && status && !isTerminalRun(status)) {
            Alert.alert(intl.formatMessage(messages.confirmArchive), intl.formatMessage(messages.archiveHint), [
                {text: intl.formatMessage(messages.cancel), style: 'cancel'},
                {text: intl.formatMessage(messages.stopArchive), style: 'destructive', onPress: () => onArchive(thread)},
            ]);
            return;
        }
        onArchive(thread);
    };

    // Do not recycle an open swipe action onto a different FlashList item.
    return (
        <ReanimatedSwipeable
            key={thread.id}
            ref={swipeable}
            overshootRight={false}
            renderRightActions={() => (
                <Pressable
                    accessibilityRole='button'
                    accessibilityLabel={actionLabel}
                    onPress={handleArchive}
                    style={({pressed}) => [styles.action, pressed && styles.actionPressed]}
                    testID={`agent_threads_list.archive.${thread.id}`}
                >
                    <CompassIcon
                        name={archived ? 'archive-arrow-up-outline' : 'archive-outline'}
                        size={20}
                        color={theme.buttonColor}
                    />
                    <Text style={styles.actionText}>{actionLabel}</Text>
                </Pressable>
            )}
        >
            <Pressable
                accessibilityRole='button'
                accessibilityActions={[{name: 'archive', label: actionLabel}]}
                onAccessibilityAction={({nativeEvent}) => {
                    if (nativeEvent.actionName === 'archive') {
                        handleArchive();
                    }
                }}
                onPress={() => onOpen(thread)}
                style={({pressed}) => [styles.row, pressed && styles.pressed]}
                testID={`agent_threads_list.harness_thread.${thread.id}`}
            >
                <View style={styles.avatar}>
                    <AgentProviderIcon
                        driverKind={thread.driver_kind}
                        size={24}
                        color={theme.centerChannelColor}
                    />
                </View>
                <View style={styles.body}>
                    <View style={styles.header}>
                        <Text
                            style={styles.title}
                            numberOfLines={1}
                        >
                            {thread.title?.trim() || intl.formatMessage(messages.untitled)}
                        </Text>
                        {timestamp > 0 && (
                            <Text style={styles.time}>{formatTimestamp(intl, timestamp)}</Text>
                        )}
                    </View>
                    <Text
                        style={styles.preview}
                        numberOfLines={1}
                    >
                        {providerName || formatDriverLabel(thread.driver_kind)}
                        {statusMessage ? (
                            <Text style={styles.status}>{` · ${intl.formatMessage(statusMessage)}`}</Text>
                        ) : (
                            <Preview rootId={thread.root_post_id}/>
                        )}
                    </Text>
                </View>
            </Pressable>
        </ReanimatedSwipeable>
    );
};

export default React.memo(HarnessThreadRow);
