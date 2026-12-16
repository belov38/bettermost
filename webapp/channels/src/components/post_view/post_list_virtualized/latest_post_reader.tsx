// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useMemo, type JSX} from 'react';
import {useSelector} from 'react-redux';

import type {Post} from '@mattermost/types/posts';

import {getConfig} from 'mattermost-redux/selectors/entities/general';
import {getPost} from 'mattermost-redux/selectors/entities/posts';

import {renderSystemAnnouncement} from 'components/post_markdown/system_message_helpers';

import {getChannelKind} from 'utils/channel_kind';
import {getLatestPostId, isSystemMessage, usePostAriaLabel} from 'utils/post_utils';

import type {GlobalState} from 'types/store';

interface Props {
    postIds?: string[];
    autotranslated: boolean;
}

const LatestPostReader = (props: Props): JSX.Element => {
    const {postIds, autotranslated} = props;
    const latestPostId = useMemo(() => getLatestPostId(postIds || []), [postIds]);
    const latestPost = useSelector<GlobalState, Post>((state) => getPost(state, latestPostId));

    const hideGuestTags = useSelector((state: GlobalState) => getConfig(state).HideGuestTags === 'true');
    const channelKind = useSelector((state: GlobalState) => getChannelKind(state, latestPost ? {id: latestPost.channel_id} : null));
    const activity = latestPost && isSystemMessage(latestPost) ? renderSystemAnnouncement(latestPost, hideGuestTags, channelKind) : null;
    const ariaLabel = usePostAriaLabel(latestPost, autotranslated, Boolean(activity));

    return (
        <span
            className='sr-only'
            aria-live='polite'
        >
            {ariaLabel}
            {activity && <>{' '}{activity}</>}
        </span>
    );
};

export default LatestPostReader;
