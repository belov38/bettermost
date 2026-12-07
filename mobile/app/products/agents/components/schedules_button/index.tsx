// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo} from 'react';
import {useIntl} from 'react-intl';
import {DeviceEventEmitter, Pressable, Text, View} from 'react-native';

import {fetchHarnessSchedules} from '@agents/actions/remote/harness';
import {goToAgentSchedules} from '@agents/screens/navigation';
import {useHarnessSchedulesSummary} from '@agents/store/harness_store';
import {
    getStyleSheet as getChannelItemStyleSheet,
    ROW_HEIGHT,
    textStyle as channelItemTextStyle,
} from '@components/channel_item/channel_item';
import CompassIcon from '@components/compass_icon';
import FormattedText from '@components/formatted_text';
import {Events, Screens} from '@constants';
import {HOME_PADDING} from '@constants/view';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {useIsTablet} from '@hooks/device';
import {usePreventDoubleTap} from '@hooks/utils';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

type Props = {
    shouldHighlightActive?: boolean;
};

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    icon: {
        color: changeOpacity(theme.sidebarText, 0.5),
        marginRight: 12,
        ...typography('Body', 500),
    },
    iconActive: {
        color: theme.sidebarText,
    },
    text: {
        flex: 1,
    },
    indicators: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginLeft: 8,
    },
    attentionDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
        backgroundColor: theme.awayIndicator,
    },
    countText: {
        color: changeOpacity(theme.sidebarText, 0.72),
        fontVariant: ['tabular-nums'],
        ...typography('Body', 75, 'SemiBold'),
    },
}));

const SchedulesButton = ({shouldHighlightActive = false}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const serverUrl = useServerUrl();
    const isTablet = useIsTablet();
    const summary = useHarnessSchedulesSummary(serverUrl);
    const commonChannelItemStyles = getChannelItemStyleSheet(theme);
    const styles = getStyleSheet(theme);

    const isActive = isTablet && shouldHighlightActive;

    useEffect(() => {
        if (serverUrl) {
            fetchHarnessSchedules(serverUrl);
        }
    }, [serverUrl]);

    const handlePress = usePreventDoubleTap(useCallback(() => {
        DeviceEventEmitter.emit(Events.ACTIVE_SCREEN, Screens.AGENT_SCHEDULES);
        goToAgentSchedules();
    }, []));

    const showCount = summary.loaded && summary.total > 0;
    const hasNeedsAttention = summary.loaded && summary.needsAttentionCount > 0;

    const accessibilityLabel = useMemo(() => {
        if (hasNeedsAttention) {
            return intl.formatMessage(
                {
                    id: 'agents.home_button.schedules_aria_attention',
                    defaultMessage: '{total, plural, =1 {1 schedule} other {{total} schedules}}, {attention} needs attention',
                },
                {total: summary.total, attention: summary.needsAttentionCount},
            );
        }
        if (showCount) {
            return intl.formatMessage(
                {
                    id: 'agents.home_button.schedules_aria_count',
                    defaultMessage: '{total, plural, =1 {1 schedule} other {{total} schedules}}',
                },
                {total: summary.total},
            );
        }
        return intl.formatMessage({
            id: 'agents.home_button.schedules',
            defaultMessage: 'Schedules',
        });
    }, [hasNeedsAttention, intl, showCount, summary.needsAttentionCount, summary.total]);

    const [containerStyle, iconStyle, textStyle] = useMemo(() => {
        const container = [
            commonChannelItemStyles.container,
            HOME_PADDING,
            isActive && commonChannelItemStyles.activeItem,
            isActive && {
                paddingLeft: HOME_PADDING.paddingLeft - commonChannelItemStyles.activeItem.borderLeftWidth,
            },
            {minHeight: ROW_HEIGHT},
        ];

        const icon = [
            styles.icon,
            isActive && styles.iconActive,
        ];

        const text = [
            styles.text,
            channelItemTextStyle.regular,
            commonChannelItemStyles.text,
            isActive && commonChannelItemStyles.textActive,
        ];

        return [container, icon, text];
    }, [styles, commonChannelItemStyles, isActive]);

    return (
        <Pressable
            style={({pressed}) => [pressed && {opacity: 0.72}]}
            onPress={handlePress}
            accessibilityRole='button'
            accessibilityLabel={accessibilityLabel}
            testID='channel_list.schedules.button'
        >
            <View style={containerStyle}>
                <CompassIcon
                    name='clock-outline'
                    style={iconStyle}
                    testID='channel_list.schedules.button-icon'
                />
                <FormattedText
                    id='agents.home_button.schedules'
                    defaultMessage='Schedules'
                    style={textStyle}
                />
                {(showCount || hasNeedsAttention) && (
                    <View style={styles.indicators}>
                        {hasNeedsAttention && (
                            <View
                                style={styles.attentionDot}
                                testID='channel_list.schedules.attention_dot'
                            />
                        )}
                        {showCount && (
                            <Text
                                style={styles.countText}
                                testID='channel_list.schedules.count'
                            >
                                {String(summary.total)}
                            </Text>
                        )}
                    </View>
                )}
            </View>
        </Pressable>
    );
};

export default React.memo(SchedulesButton);
