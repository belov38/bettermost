// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {connect} from 'react-redux';
import {bindActionCreators} from 'redux';
import type {Dispatch} from 'redux';

import type {Channel} from '@mattermost/types/channels';

import {fetchChannelRemotes} from 'mattermost-redux/actions/shared_channels';
import {Preferences, Permissions} from 'mattermost-redux/constants';
import {conversationPreview, hasConversationRows, readOptions, resolveSkin, writeOptions} from 'mattermost-redux/constants/skin_engine';
import {createSelector} from 'mattermost-redux/selectors/create_selector';
import {makeGetChannelUnreadCount, getPendingJoinRequestsCount} from 'mattermost-redux/selectors/entities/channels';
import {getCurrentUserId, getMyChannelMemberships} from 'mattermost-redux/selectors/entities/common';
import {getConfig, isDiscoverableChannelsEnabled} from 'mattermost-redux/selectors/entities/general';
import {getPost, getPostIdsInChannel} from 'mattermost-redux/selectors/entities/posts';
import {getBool, getInt, getTheme} from 'mattermost-redux/selectors/entities/preferences';
import {haveIChannelPermission} from 'mattermost-redux/selectors/entities/roles';
import {getRemoteNamesForChannel} from 'mattermost-redux/selectors/entities/shared_channels';
import {getCurrentTeamId} from 'mattermost-redux/selectors/entities/teams';
import {getCurrentTimezone} from 'mattermost-redux/selectors/entities/timezone';
import {isChannelMuted} from 'mattermost-redux/utils/channel_utils';

import {markMostRecentPostInChannelAsUnread, unsetEditingPost} from 'actions/post_actions';
import {clearChannelSelection, multiSelectChannelAdd, multiSelectChannelTo} from 'actions/views/channel_sidebar';
import {closeRightHandSide} from 'actions/views/rhs';
import {getFirstChannelName} from 'selectors/onboarding';
import {getIsRhsOpen, getRhsState} from 'selectors/rhs';
import {isChannelSelected} from 'selectors/views/channel_sidebar';

import {
    GenericTaskSteps,
    OnboardingTaskCategory,
    OnboardingTasksName,
} from 'components/onboarding_tasks';
import {FINISHED, OnboardingTourSteps, TutorialTourName} from 'components/tours';

import {getChannelKind} from 'utils/channel_kind';
import Constants from 'utils/constants';

import type {GlobalState} from 'types/store';

import SidebarChannelLink from './sidebar_channel_link';

type OwnProps = {
    channel: Channel;
};

const getNavigation = createSelector(
    'getNavigation',
    getTheme,
    (state: GlobalState) => getConfig(state).AllowedThemes,
    (theme, policy) => {
        const allowed = policy?.split(',').map((id) => id.trim()).filter(Boolean);
        if (allowed?.length && !allowed.includes(theme.type?.toLowerCase() || '')) {
            return undefined;
        }
        const skin = writeOptions(theme, readOptions(theme, allowed));
        return resolveSkin({...theme, skin})?.navigation;
    },
);

function makeMapStateToProps() {
    const getUnreadCount = makeGetChannelUnreadCount();

    return (state: GlobalState, ownProps: OwnProps) => {
        const member = getMyChannelMemberships(state)[ownProps.channel.id];
        const unreadCount = getUnreadCount(state, ownProps.channel.id);
        const config = getConfig(state);
        const enableTutorial = config.EnableTutorial === 'true';
        const currentUserId = getCurrentUserId(state);
        const tutorialStep = getInt(state, TutorialTourName.ONBOARDING_TUTORIAL_STEP, currentUserId, 0);
        const triggerStep = getInt(state, OnboardingTaskCategory, OnboardingTasksName.CHANNELS_TOUR, FINISHED);
        const channelTourTriggered = triggerStep === GenericTaskSteps.STARTED;
        const isOnboardingFlowEnabled = config.EnableOnboardingFlow;
        const showChannelsTour = enableTutorial && tutorialStep === OnboardingTourSteps.CHANNELS_AND_DIRECT_MESSAGES;
        const showChannelsTutorialStep = showChannelsTour && channelTourTriggered && isOnboardingFlowEnabled === 'true';

        const remoteNames = ownProps.channel?.shared ?
            getRemoteNamesForChannel(state, ownProps.channel.id) : [];

        const teamId = getCurrentTeamId(state);
        const channel = ownProps.channel;
        const discoverableFeatureEnabled = isDiscoverableChannelsEnabled(state);
        const canManageJoinRequests = discoverableFeatureEnabled &&
            channel.type === Constants.PRIVATE_CHANNEL &&
            channel.discoverable === true &&
            haveIChannelPermission(
                state,
                teamId,
                channel.id,
                Permissions.MANAGE_CHANNEL_JOIN_REQUESTS,
            );
        const hasPendingJoinRequests = Boolean(
            canManageJoinRequests &&
            getPendingJoinRequestsCount(state, channel.id) > 0,
        );

        const style = getNavigation(state);
        const navigation = style && getChannelKind(state, channel) === 'channel' ? style : undefined;
        const latest = hasConversationRows(navigation) && member && getPostIdsInChannel(state, channel.id)?.[0];
        const post = latest ? getPost(state, latest) : undefined;
        const preview = post && post.channel_id === channel.id ? conversationPreview(channel.last_post_at, post.create_at, post.delete_at, post.type, post.message) : '';

        return {
            timeZone: hasConversationRows(navigation) ? getCurrentTimezone(state) : undefined,
            military: hasConversationRows(navigation) && getBool(state, Preferences.CATEGORY_DISPLAY_SETTINGS, Preferences.USE_MILITARY_TIME, false),
            navigation,
            preview,
            unreadMentions: unreadCount.mentions,
            unreadMsgs: unreadCount.messages,
            isUnread: unreadCount.showUnread,
            isMuted: isChannelMuted(member),
            hasUrgent: unreadCount.hasUrgent,
            isChannelSelected: isChannelSelected(state, ownProps.channel.id),
            firstChannelName: showChannelsTutorialStep ? getFirstChannelName(state) : '',
            showChannelsTutorialStep,
            rhsState: getRhsState(state),
            rhsOpen: getIsRhsOpen(state),
            remoteNames,
            hasPendingJoinRequests,
        };
    };
}

function mapDispatchToProps(dispatch: Dispatch) {
    return {
        actions: bindActionCreators({
            markMostRecentPostInChannelAsUnread,
            unsetEditingPost,
            clearChannelSelection,
            multiSelectChannelTo,
            multiSelectChannelAdd,
            closeRightHandSide,
            fetchChannelRemotes,
        }, dispatch),
    };
}

export default connect(makeMapStateToProps, mapDispatchToProps)(SidebarChannelLink);
