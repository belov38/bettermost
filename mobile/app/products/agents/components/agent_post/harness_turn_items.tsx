// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import {defineMessages, useIntl, type MessageDescriptor} from 'react-intl';
import {Pressable, Text, View} from 'react-native';

import {TOUCH_TARGET_SIZE} from '@agents/constants';
import CompassIcon from '@components/compass_icon';
import {useTheme} from '@context/theme';
import {golosTypography} from '@utils/golos_typography';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import ActionDetails from './action_details';
import {getActionSummary} from './action_summary';

import type {AgentTurnItem, AgentTurnItemKind, AgentTurnItemStatus} from '@agents/types';

export interface HarnessTurnItemsProps {
    postId: string;
    items: AgentTurnItem[];
    runStatus?: string;
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'interrupted']);

function reconcileItemStatus(item: AgentTurnItem, runStatus?: string): AgentTurnItemStatus {
    if (!runStatus || !TERMINAL_RUN_STATUSES.has(runStatus)) {
        return item.status;
    }
    if (item.status !== 'running' && item.status !== 'pending') {
        return item.status;
    }
    if (runStatus === 'completed') {
        const payload = item.payload;
        const exitCode = typeof payload?.exit_code === 'number' ? payload.exit_code : payload?.exitCode;
        if ((typeof exitCode === 'number' && exitCode !== 0) || payload?.is_error === true) {
            return 'failed';
        }
        return 'completed';
    }
    return 'failed';
}

const stepKinds: Partial<Record<AgentTurnItemKind, MessageDescriptor>> = defineMessages({
    command: {id: 'agents.harness.post.command', defaultMessage: 'Command'},
    file_change: {id: 'agents.harness.post.file_change', defaultMessage: 'File change'},
    tool_call: {id: 'agents.harness.post.tool_call', defaultMessage: 'Tool'},
    plan: {id: 'agents.harness.post.plan', defaultMessage: 'Plan'},
    annotation: {id: 'agents.harness.post.annotation', defaultMessage: 'Note'},
    error: {id: 'agents.harness.post.error', defaultMessage: 'Error'},
});

const stepStatuses: Record<AgentTurnItemStatus, MessageDescriptor> = defineMessages({
    pending: {id: 'agents.harness.post.pending', defaultMessage: 'Pending'},
    running: {id: 'agents.harness.post.running', defaultMessage: 'Running'},
    completed: {id: 'agents.harness.post.completed', defaultMessage: 'Completed'},
    failed: {id: 'agents.harness.post.failed', defaultMessage: 'Failed'},
    rejected: {id: 'agents.tool_call.status.rejected', defaultMessage: 'Rejected'},
});

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        marginBottom: 4,
    },
    toggle: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: TOUCH_TARGET_SIZE,
        paddingVertical: 4,
    },
    toggleText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...golosTypography('Body', 75),
    },
    list: {
        marginTop: 4,
        gap: 8,
    },
    itemCard: {
        padding: 10,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.12),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.03),
        gap: 6,
    },
    itemHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 6,
    },
    kindChip: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: changeOpacity(theme.buttonBg, 0.12),
    },
    kindText: {
        color: theme.buttonBg,
        textTransform: 'uppercase',
        ...golosTypography('Body', 25, 'SemiBold'),
    },
    itemTitle: {
        color: theme.centerChannelColor,
        ...golosTypography('Body', 75, 'SemiBold'),
    },
    statusChip: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 8,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.1),
    },
    statusCompleted: {
        backgroundColor: changeOpacity(theme.onlineIndicator, 0.16),
    },
    statusFailed: {
        backgroundColor: changeOpacity(theme.dndIndicator, 0.16),
    },
    statusText: {
        color: theme.centerChannelColor,
        textTransform: 'capitalize',
        ...golosTypography('Body', 25, 'SemiBold'),
    },
}));

const HarnessTurnItems = ({postId, items, runStatus}: HarnessTurnItemsProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const [expanded, setExpanded] = useState(false);
    const stepCount = intl.formatMessage({
        id: 'agents.harness.post.steps_count',
        defaultMessage: '{count, plural, one {# step} other {# steps}}',
    }, {count: items.length});

    if (items.length === 0) {
        return null;
    }

    return (
        <View
            style={styles.container}
            testID={`agents.harness.steps.${postId}`}
        >
            <Pressable
                accessibilityRole='button'
                accessibilityState={{expanded}}
                accessibilityLabel={stepCount}
                onPress={() => setExpanded((prev) => !prev)}
                style={({pressed}) => [styles.toggle, pressed && {opacity: 0.72}]}
                testID={`agents.harness.steps.${postId}.toggle`}
            >
                <CompassIcon
                    name='format-list-bulleted'
                    size={14}
                    color={changeOpacity(theme.centerChannelColor, 0.64)}
                />
                <Text style={styles.toggleText}>{stepCount}</Text>
                <CompassIcon
                    name={expanded ? 'chevron-down' : 'chevron-right'}
                    size={16}
                    color={changeOpacity(theme.centerChannelColor, 0.64)}
                />
            </Pressable>

            {expanded && (
                <View
                    style={styles.list}
                    testID={`agents.harness.steps.${postId}.list`}
                >
                    {items.map((item) => {
                        const action = item.kind === 'tool_call' ? getActionSummary({tool_name: item.title, ...item.payload}, intl, item.title) : undefined;
                        const title = action ? [action.service, action.label].filter(Boolean).join(' · ') : item.title;
                        const kind = stepKinds[item.kind];
                        const kindLabel = kind ? intl.formatMessage(kind) : item.kind.replace(/_/g, ' ');
                        const effectiveStatus = reconcileItemStatus(item, runStatus);
                        const status = stepStatuses[effectiveStatus];
                        return (
                            <View
                                key={item.id}
                                style={styles.itemCard}
                                testID={`agents.harness.step.${item.id}`}
                            >
                                <View style={styles.itemHeader}>
                                    <View style={styles.kindChip}>
                                        <Text style={styles.kindText}>{kindLabel}</Text>
                                    </View>
                                    <View
                                        style={[
                                            styles.statusChip,
                                            effectiveStatus === 'completed' && styles.statusCompleted,
                                            (effectiveStatus === 'failed' || effectiveStatus === 'rejected') && styles.statusFailed,
                                        ]}
                                    >
                                        <Text style={styles.statusText}>{status ? intl.formatMessage(status) : effectiveStatus}</Text>
                                    </View>
                                </View>
                                {Boolean(title) && <Text style={styles.itemTitle}>{title}</Text>}
                                <ActionDetails
                                    payload={item.payload}
                                    testID={`agents.harness.step.${item.id}.details`}
                                />
                            </View>
                        );
                    })}
                </View>
            )}
        </View>
    );
};

export default HarnessTurnItems;
