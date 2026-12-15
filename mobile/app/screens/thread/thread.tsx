// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useIsFocused} from '@react-navigation/native';
import {useNavigation} from 'expo-router';
import React, {useCallback, useEffect, useLayoutEffect, useState} from 'react';
import {type LayoutChangeEvent, StyleSheet} from 'react-native';
import {type Edge, SafeAreaView} from 'react-native-safe-area-context';

import {storeLastViewedThreadIdAndServer, removeLastViewedThreadIdAndServer} from '@actions/app/global';
import AgentConversationScreen from '@agents/screens/agent_conversation';
import FloatingCallContainer from '@calls/components/floating_call_container';
import RoundedHeaderContext from '@components/rounded_header_context';
import {Screens} from '@constants';
import useAndroidHardwareBackHandler from '@hooks/android_back_handler';
import useDidUpdate from '@hooks/did_update';
import EphemeralStore from '@store/ephemeral_store';
import {NavigationStore} from '@store/navigation_store';

import ThreadContent from './thread_content';
import ThreadFollowButton from './thread_follow_button';

import type {AgentThread} from '@agents/types';
import type PostModel from '@typings/database/models/servers/post';

type ThreadProps = {
    agentThread?: AgentThread;
    isCRTEnabled: boolean;
    includeChannelBanner: boolean;
    showJoinCallBanner: boolean;
    isInACall: boolean;
    showIncomingCalls: boolean;
    rootId: string;
    rootPost?: PostModel;
    scheduledPostCount: number;
};

const styles = StyleSheet.create({
    flex: {flex: 1},
});

const safeAreaViewEdges: Edge[] = ['left', 'right', 'bottom'];

const agentInsets: Edge[] = ['top', 'left', 'right', 'bottom'];

const Thread = ({
    agentThread,
    isCRTEnabled,
    includeChannelBanner,
    rootId,
    rootPost,
    showJoinCallBanner,
    isInACall,
    showIncomingCalls,
    scheduledPostCount,
}: ThreadProps) => {
    const [containerHeight, setContainerHeight] = useState(0);
    const navigation = useNavigation();
    const isVisible = useIsFocused();

    useAndroidHardwareBackHandler(Screens.THREAD, navigation.goBack);

    const isAgentConversation = Boolean(agentThread);
    useLayoutEffect(() => {
        navigation.setOptions({
            headerShown: !isAgentConversation,
            headerRight: !isAgentConversation && isCRTEnabled && rootId ? () => <ThreadFollowButton threadId={rootId}/> : undefined,
        });
    }, [rootId, isCRTEnabled, isAgentConversation, navigation]);

    useEffect(() => {
        // when opened from notification, first screen in stack is HOME
        // if last screen was global thread or thread opened from notification, store the last viewed thread id
        const isFromGlobalOrNotification = NavigationStore.getScreensInStack()[1] === Screens.GLOBAL_THREADS || NavigationStore.getScreensInStack()[1] === Screens.HOME;
        if (isCRTEnabled && isFromGlobalOrNotification) {
            storeLastViewedThreadIdAndServer(rootId);
        }

        return () => {
            if (isCRTEnabled) {
                removeLastViewedThreadIdAndServer();
            }
            if (rootId === EphemeralStore.getCurrentThreadId()) {
                EphemeralStore.setCurrentThreadId('');
            }
        };
    }, [isCRTEnabled, rootId]);

    useDidUpdate(() => {
        if (!rootPost) {
            navigation.goBack();
        }
    }, [rootPost]);

    const onLayout = useCallback((e: LayoutChangeEvent) => {
        setContainerHeight(e.nativeEvent.layout.height);
    }, []);

    const showFloatingCallContainer = showJoinCallBanner || isInACall || showIncomingCalls;

    const content = rootPost && (
        <ThreadContent
            rootId={rootId}
            rootPost={rootPost}
            scheduledPostCount={scheduledPostCount}
            containerHeight={containerHeight}
            enabled={isVisible}
            includeChannelBanner={includeChannelBanner}
        />
    );

    return (
        <SafeAreaView
            style={styles.flex}
            edges={agentThread ? agentInsets : safeAreaViewEdges}
            testID='thread.screen'
            onLayout={onLayout}
        >
            {agentThread ? (
                <AgentConversationScreen
                    thread={agentThread}
                    onBack={navigation.goBack}
                >
                    {content}
                </AgentConversationScreen>
            ) : (
                <>
                    <RoundedHeaderContext/>
                    {content}
                </>
            )}
            {showFloatingCallContainer &&
            <FloatingCallContainer
                channelId={rootPost?.channelId}
                showJoinCallBanner={showJoinCallBanner}
                showIncomingCalls={showIncomingCalls}
                isInACall={isInACall}
                threadScreen={true}
            />
            }
        </SafeAreaView>
    );
};

export default Thread;
