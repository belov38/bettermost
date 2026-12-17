// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useMemo} from 'react';
import {useIntl} from 'react-intl';
import {StyleSheet, Text, TouchableOpacity, View} from 'react-native';

import Badge from '@components/badge';
import ChannelIcon from '@components/channel_icon';
import CompassIcon from '@components/compass_icon';
import {General} from '@constants';
import {channelMark, hasConversationRows, resolveSkin} from '@constants/skin_engine';
import {HOME_PADDING} from '@constants/view';
import {useTheme} from '@context/theme';
import {useIsTablet} from '@hooks/device';
import {isDMorGM} from '@utils/channel';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {skinFont} from '@utils/theme/chat_skin';
import {getFormattedTime} from '@utils/time';
import {typography} from '@utils/typography';
import {getUserIdFromChannelName} from '@utils/user';

import {ChannelBody} from './channel_body';

import type ChannelModel from '@typings/database/models/servers/channel';

type Props = {
    channel: ChannelModel | Channel;
    currentUserId: string;
    hasDraft: boolean;
    description?: string;
    timezone?: string;
    military?: boolean;
    activity?: {at: number; message: string};
    isActive: boolean;
    isMuted: boolean;
    membersCount: number;
    isUnread: boolean;
    mentionsCount: number;
    onPress: (channel: ChannelModel | Channel) => void;
    teamDisplayName?: string;
    testID?: string;
    hasCall: boolean;
    isOnCenterBg?: boolean;
    showChannelName?: boolean;
    isOnHome?: boolean;
    urgentMentionCount?: number;
}

export const ROW_HEIGHT = 40;
export const ROW_HEIGHT_WITH_TEAM = 58;

export const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    container: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    selectedLabel: {color: theme.buttonColor},
    detail: {flex: 1, gap: 2},
    heading: {flexDirection: 'row', alignItems: 'center'},
    summary: {...typography('Body', 100), color: changeOpacity(theme.sidebarText, 0.78)},
    time: {...typography('Body', 50), marginLeft: 'auto', paddingLeft: 5, color: changeOpacity(theme.sidebarText, 0.76)},
    mark: {width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center'},
    initial: {...typography('Body', 400, 'SemiBold'), color: '#ffffff'},
    hash: {...typography('Body', 500), width: 24, textAlign: 'center', color: theme.sidebarText},
    divider: {borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: changeOpacity(theme.sidebarText, 0.18)},
    icon: {
        marginRight: 12,
    },
    text: {
        color: changeOpacity(theme.sidebarText, 0.72),
    },
    highlight: {
        color: theme.sidebarUnreadText,
    },
    textOnCenterBg: {
        color: theme.centerChannelColor,
    },
    muted: {
        color: changeOpacity(theme.sidebarText, 0.32),
    },
    mutedOnCenterBg: {
        color: changeOpacity(theme.centerChannelColor, 0.32),
    },
    badge: {
        borderColor: theme.sidebarBg,
        marginLeft: 4,

        //Overwrite default badge styles
        position: undefined,
        top: undefined,
        left: undefined,
        alignSelf: undefined,
    },
    badgeOnCenterBg: {
        color: theme.buttonColor,
        backgroundColor: theme.buttonBg,
        borderColor: theme.centerChannelBg,
    },
    urgentBadge: {
        color: theme.buttonColor,
        backgroundColor: theme.dndIndicator,
    },
    mutedBadge: {
        opacity: 0.32,
    },
    activeItem: {
        backgroundColor: changeOpacity(theme.sidebarTextActiveColor, 0.1),
        borderLeftColor: theme.sidebarTextActiveBorder,
        borderLeftWidth: 5,
    },
    textActive: {
        color: theme.sidebarText,
    },
    hasCall: {
        textAlign: 'right',
    },
    filler: {
        flex: 1,
    },
}));

export const textStyle = StyleSheet.create({
    bold: typography('Body', 200, 'SemiBold'),
    regular: typography('Body', 200, 'Regular'),
});

const ChannelItem = ({
    channel,
    currentUserId,
    hasDraft,
    description,
    timezone = '',
    military = false,
    activity,
    isActive,
    isMuted,
    membersCount,
    isUnread,
    mentionsCount,
    onPress,
    teamDisplayName = '',
    testID,
    hasCall,
    isOnCenterBg = false,
    showChannelName = false,
    isOnHome = false,
    urgentMentionCount = 0,
}: Props) => {
    const {formatMessage} = useIntl();
    const theme = useTheme();
    const isTablet = useIsTablet();
    const styles = getStyleSheet(theme);
    const skin = isOnHome ? resolveSkin(theme) : undefined;
    const navigation = skin?.navigation;
    const conversation = hasConversationRows(navigation);
    const linear = navigation === 'linear';
    const discord = navigation === 'discord';

    const channelName = (showChannelName && !isDMorGM(channel)) ? channel.name : '';

    // Make it bolded if it has unreads or mentions
    const isBolded = isUnread || mentionsCount > 0;
    const showActive = isActive && isTablet;

    const teammateId = (channel.type === General.DM_CHANNEL) ? getUserIdFromChannelName(currentUserId, channel.name) : undefined;
    const isOwnDirectMessage = (channel.type === General.DM_CHANNEL) && currentUserId === teammateId;

    let displayName = 'displayName' in channel ? channel.displayName : channel.display_name;
    if (isOwnDirectMessage) {
        displayName = formatMessage({id: 'channel_header.directchannel.you', defaultMessage: '{displayName} (you)'}, {displayName});
    }

    const deleteAt = 'deleteAt' in channel ? channel.deleteAt : channel.delete_at;
    const simple = channel.type === General.OPEN_CHANNEL && !channel.shared && !deleteAt && !hasDraft;
    const mark = simple && conversation ? channelMark(displayName || channel.name, channel.id) : undefined;
    const selected = showActive && navigation === 'telegram';
    const selectedText = selected && styles.selectedLabel;
    const channelItemTestId = `${testID}.${channel.name}`;

    const height = useMemo(() => {
        return (teamDisplayName && !isTablet) ? ROW_HEIGHT_WITH_TEAM : ROW_HEIGHT;
    }, [teamDisplayName, isTablet]);

    const handleOnPress = useCallback(() => {
        onPress(channel);
    }, [channel, onPress]);

    const textStyles = useMemo(() => [
        isBolded && !isMuted ? textStyle.bold : textStyle.regular,
        styles.text,
        isBolded && styles.highlight,
        showActive ? styles.textActive : null,
        isOnCenterBg ? styles.textOnCenterBg : null,
        isMuted && styles.muted,
        isMuted && isOnCenterBg && styles.mutedOnCenterBg,
        ...(skin ? [linear && typography('Body', 100, isBolded && !isMuted ? 'SemiBold' : 'Regular'), skinFont(skin, isBolded && !isMuted), selectedText] : []),
    ], [isBolded, styles, isMuted, showActive, isOnCenterBg, skin, linear, selectedText]);

    const containerStyle = useMemo(() => [
        styles.container,
        isOnHome && HOME_PADDING,
        showActive && styles.activeItem,
        showActive && isOnHome && {
            paddingLeft: HOME_PADDING.paddingLeft - styles.activeItem.borderLeftWidth,
        },
        {minHeight: height},
        ...(skin ? [
            conversation && {minHeight: 70, paddingVertical: 8},
            navigation === 'whatsapp' && styles.divider,
            selected && {backgroundColor: theme.buttonBg, borderLeftColor: theme.buttonBg},
            discord && {minHeight: 46, borderRadius: 8},
            linear && {minHeight: 44, borderRadius: 6},
        ] : []),
    ], [height, showActive, styles, isOnHome, skin, conversation, navigation, selected, theme, discord, linear]);

    const icon = simple && discord ? (
        <Text style={[styles.hash, skinFont(skin), styles.icon]}>{'#'}</Text>
    ) : (
        <ChannelIcon
            hasDraft={hasDraft}
            isActive={isTablet && isActive}
            isOnCenterBg={isOnCenterBg}
            isUnread={isBolded}
            isArchived={deleteAt > 0}
            membersCount={membersCount}
            name={channel.name}
            shared={channel.shared}
            size={conversation ? 44 : 24}
            type={channel.type}
            isMuted={isMuted}
            style={styles.icon}
        />
    );
    const body = (
        <ChannelBody
            displayName={displayName}
            isMuted={isMuted}
            teamDisplayName={teamDisplayName}
            teammateId={teammateId}
            testId={channelItemTestId}
            textStyles={textStyles}
            channelName={channelName}
        />
    );
    let summary = activity?.message || description;
    if (conversation && !summary && !isDMorGM(channel)) {
        summary = channel.type === General.PRIVATE_CHANNEL ?
            formatMessage({id: 'playbooks.start_run.create_new_channel.private_channel', defaultMessage: 'Private channel'}) :
            formatMessage({id: 'playbooks.start_run.create_new_channel.public_channel', defaultMessage: 'Public channel'});
    }

    return (
        <TouchableOpacity onPress={handleOnPress}>
            <View
                style={containerStyle}
                testID={channelItemTestId}
            >
                {mark ? (
                    <View style={[styles.mark, styles.icon, {backgroundColor: mark.color}]}>
                        <Text style={[styles.initial, skinFont(skin, true)]}>{mark.letter}</Text>
                    </View>
                ) : icon}
                {conversation ? (
                    <View style={styles.detail}>
                        <View style={styles.heading}>
                            {body}
                            {activity && (
                                <Text style={[styles.time, skinFont(skin), selectedText]}>{getFormattedTime(military, timezone, activity.at)}</Text>
                            )}
                        </View>
                        {Boolean(summary) && (
                            <Text
                                numberOfLines={1}
                                style={[styles.summary, skinFont(skin), selectedText]}
                            >{summary}</Text>
                        )}
                    </View>
                ) : (
                    <>
                        {body}
                        <View style={styles.filler}/>
                    </>
                )}
                <Badge
                    testID={`${channelItemTestId}.badge`}
                    visible={mentionsCount > 0}
                    value={mentionsCount}
                    style={[
                        styles.badge,
                        isMuted && styles.mutedBadge,
                        isOnCenterBg && styles.badgeOnCenterBg,
                        urgentMentionCount > 0 && styles.urgentBadge,
                    ]}
                />
                {hasCall &&
                <CompassIcon
                    name='phone-in-talk'
                    size={16}
                    style={[textStyles, styles.hasCall]}
                />
                }
            </View>
        </TouchableOpacity>
    );
};

export default ChannelItem;
