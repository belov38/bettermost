// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {type JSX} from 'react';

import type {Channel} from '@mattermost/types/channels';

import {hasConversationRows, type NavigationStyle} from 'mattermost-redux/constants/skin_engine';

import ChannelTypeIcon, {useChannelIconOverrideName} from 'components/channel_type_icon';
import SkinChannelMark, {canShowChannelMark} from 'components/skin_channel_mark';

type Props = {
    channel: Channel;
    icon: JSX.Element | null;
    navigation?: NavigationStyle;
    label?: string;
};

function SidebarChannelIcon({channel, icon, navigation, label}: Props) {
    const showMark = (hasConversationRows(navigation) || navigation === 'discord') && canShowChannelMark(channel);
    const overrideName = useChannelIconOverrideName(showMark ? channel : undefined);

    if (showMark && !overrideName) {
        return (
            <SkinChannelMark
                channel={channel}
                label={label}
                hashtag={navigation === 'discord'}
            />
        );
    }
    if (channel.delete_at !== 0) {
        return <ChannelTypeIcon channel={channel}/>;
    }
    return icon;
}

export default SidebarChannelIcon;
