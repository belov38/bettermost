// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useState} from 'react';
import {Pressable, ScrollView, Text, View} from 'react-native';

import {TOUCH_TARGET_SIZE} from '@agents/constants';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import type {AgentTurnItem} from '@agents/types';

export interface HarnessTurnItemsProps {
    postId: string;
    items: AgentTurnItem[];
}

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
        marginTop: 6,
        marginBottom: 4,
    },
    toggle: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: TOUCH_TARGET_SIZE - 8,
        paddingVertical: 4,
    },
    toggleText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        ...typography('Body', 75, 'SemiBold'),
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
        flex: 1,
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
                onPress={() => setExpanded((prev) => !prev)}
                style={({pressed}) => [styles.toggle, pressed && {opacity: 0.72}]}
                testID={`agents.harness.steps.${postId}.toggle`}
            >
                <CompassIcon
                    name={expanded ? 'chevron-down' : 'chevron-right'}
                    size={16}
                    color={changeOpacity(theme.centerChannelColor, 0.64)}
                />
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
            </Pressable>

            {expanded && (
                <View
                    style={styles.list}
                    testID={`agents.harness.steps.${postId}.list`}
                >
                    {items.map((item) => {
                        const preview = formatPayloadPreview(item.payload);
                        return (
                            <View
                                key={item.id}
                                style={styles.itemCard}
                                testID={`agents.harness.step.${item.id}`}
                            >
                                <View style={styles.itemHeader}>
                                    <View style={styles.kindChip}>
                                        <Text style={styles.kindText}>{item.kind.replace(/_/g, ' ')}</Text>
                                    </View>
                                    <Text
                                        style={styles.itemTitle}
                                        numberOfLines={1}
                                    >
                                        {item.title || item.native_item_id || item.kind}
                                    </Text>
                                    <View
                                        style={[
                                            styles.statusChip,
                                            item.status === 'completed' && styles.statusCompleted,
                                            (item.status === 'failed' || item.status === 'rejected') && styles.statusFailed,
                                        ]}
                                    >
                                        <Text style={styles.statusText}>{item.status}</Text>
                                    </View>
                                </View>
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
