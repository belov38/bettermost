// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {Channel} from '@mattermost/types/channels';

import {channelMark} from 'mattermost-redux/constants/skin_engine';

import Constants from 'utils/constants';

// Preserve the existing status, privacy and shared-channel indicators.
export function canShowChannelMark(channel: Channel) {
    return channel.type === Constants.OPEN_CHANNEL && !channel.delete_at && !channel.shared;
}

type Props = {
    channel: Channel;
    label?: string;
    hashtag?: boolean;
};

export default function SkinChannelMark({channel, label = channel.display_name, hashtag}: Props) {
    const mark = hashtag ? undefined : channelMark(label, channel.id);
    return (
        <span
            aria-hidden='true'
            className='SkinChannelMark'
            style={{backgroundColor: mark?.color}}
        >
            {mark?.letter || '#'}
        </span>
    );
}
