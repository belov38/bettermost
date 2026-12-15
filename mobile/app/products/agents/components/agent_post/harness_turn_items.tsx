// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import {defineMessages, useIntl, type MessageDescriptor} from 'react-intl';
import {Pressable, ScrollView, Text, View} from 'react-native';

import {TOUCH_TARGET_SIZE} from '@agents/constants';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentTurnItem, AgentTurnItemKind, AgentTurnItemStatus} from '@agents/types';

export interface HarnessTurnItemsProps {
    postId: string;
    items: AgentTurnItem[];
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

function formatPayloadPreview(payload: Record<string, unknown> | undefined): string {
    if (!payload || Object.keys(payload).length === 0) {
        return '';
    }
    try {
        return JSON.stringify(payload, null, 2);
    } catch {
        return String(payload);
    }
}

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
        ...typography('Body', 75),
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
        ...typography('Body', 25, 'SemiBold'),
    },
    itemTitle: {
        color: theme.centerChannelColor,
        ...typography('Body', 75, 'SemiBold'),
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
        ...typography('Body', 25, 'SemiBold'),
    },
    payloadScroll: {
        maxHeight: 240,
        borderRadius: 4,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.06),
        padding: 8,
    },
    payloadText: {
        color: changeOpacity(theme.centerChannelColor, 0.85),
        fontFamily: 'monospace',
        ...typography('Body', 50),
    },
}));

const HarnessTurnItems = ({postId, items}: HarnessTurnItemsProps) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);
    const [expanded, setExpanded] = useState(false);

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
                onPress={() => setExpanded((prev) => !prev)}
                style={({pressed}) => [styles.toggle, pressed && {opacity: 0.72}]}
                testID={`agents.harness.steps.${postId}.toggle`}
            >
                <CompassIcon
                    name='console'
                    size={14}
                    color={changeOpacity(theme.centerChannelColor, 0.64)}
                />
                <FormattedText
                    id='agents.harness.post.steps_count'
                    defaultMessage='{count, plural, one {# step} other {# steps}}'
                    values={{count: items.length}}
                    style={styles.toggleText}
                />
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
                        const preview = formatPayloadPreview(item.payload);
                        const kind = stepKinds[item.kind];
                        const kindLabel = kind ? intl.formatMessage(kind) : item.kind.replace(/_/g, ' ');
                        const status = stepStatuses[item.status];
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
                                            item.status === 'completed' && styles.statusCompleted,
                                            (item.status === 'failed' || item.status === 'rejected') && styles.statusFailed,
                                        ]}
                                    >
                                        <Text style={styles.statusText}>{status ? intl.formatMessage(status) : item.status}</Text>
                                    </View>
                                </View>
                                {Boolean(item.title || item.native_item_id) && (
                                    <Text style={styles.itemTitle}>{item.title || item.native_item_id}</Text>
                                )}
                                {Boolean(preview) && (
                                    <ScrollView
                                        style={styles.payloadScroll}
                                        nestedScrollEnabled={true}
                                    >
                                        <Text style={styles.payloadText}>{preview}</Text>
                                    </ScrollView>
                                )}
                            </View>
                        );
                    })}
                </View>
            )}
        </View>
    );
};

export default HarnessTurnItems;
