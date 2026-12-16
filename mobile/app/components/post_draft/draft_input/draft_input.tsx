// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useMemo} from 'react';
import {useIntl} from 'react-intl';
import {type LayoutChangeEvent, Platform, ScrollView, Text, View} from 'react-native';
import {useAnimatedReaction, useSharedValue} from 'react-native-reanimated';
import {type Edge, SafeAreaView, useSafeAreaInsets} from 'react-native-safe-area-context';
import {scheduleOnRN} from 'react-native-worklets';

import RewritingIndicator from '@agents/components/rewriting_indicator';
import {useAgentConversation} from '@agents/screens/agent_conversation/context';
import {useCurrentCall} from '@calls/state';
import {Screens} from '@constants';
import {resolveSkin} from '@constants/skin_engine';
import {useKeyboardState} from '@context/keyboard_state';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {useIsTablet} from '@hooks/device';
import {usePersistentNotificationProps} from '@hooks/persistent_notification_props';
import {useVoiceRecorder} from '@hooks/use_voice_recorder';
import {navigateToScreen} from '@screens/navigation';
import CallbackStore from '@store/callback_store';
import {useCurrentScreen} from '@store/navigation_store';
import {persistentNotificationsConfirmation} from '@utils/post';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import PostInput from '../post_input';
import QuickActions from '../quick_actions';
import SendAction from '../send_button';
import Typing from '../typing';
import Uploads from '../uploads';
import VoiceRecordButton from '../voice_recorder/voice_record_button';
import VoiceRecordingBar from '../voice_recorder/voice_recording_bar';

import Header from './header';

import type {AvailableScreens} from '@typings/screens/navigation';

export type Props = {
    testID?: string;
    channelId: string;
    channelType?: ChannelType;
    channelName?: string;
    rootId?: string;
    currentUserId: string;
    canShowPostPriority?: boolean;
    location?: AvailableScreens;

    // Post Props
    postPriority: PostPriority;
    postBoRConfig?: PostBoRConfig;
    updatePostPriority: (postPriority: PostPriority) => void;
    updatePostBoRStatus: (config: PostBoRConfig) => void;
    persistentNotificationInterval: number;
    persistentNotificationMaxRecipients: number;

    // Cursor Position Handler
    updateCursorPosition: React.Dispatch<React.SetStateAction<number>>;
    cursorPosition: number;

    // Send Handler
    sendMessage: (schedulingInfo?: SchedulingInfo) => Promise<void | {data?: boolean; error?: unknown}>;
    canSend: boolean;
    maxMessageLength: number;

    // Draft Handler
    files: FileInfo[];
    value: string;
    uploadFileError: React.ReactNode;
    updateValue: React.Dispatch<React.SetStateAction<string>>;
    addFiles: (files: FileInfo[]) => void;
    updatePostInputTop: (top: number) => void;
    setIsFocused: (isFocused: boolean) => void;
    scheduledPostsEnabled: boolean;
    canUploadFiles?: boolean;
    canUploadFilesByPolicy?: boolean;
    maxFileSize?: number;
    onPostCreated?: (postId: string) => void;
}

const SAFE_AREA_VIEW_EDGES: Edge[] = ['left', 'right'];

const getStyleSheet = makeStyleSheetFromTheme((theme) => {
    const skin = resolveSkin(theme);
    return {
        agentWrapper: {
            backgroundColor: theme.centerChannelBg,
            paddingHorizontal: 16,
            paddingVertical: 12,
            flexDirection: 'row',
        },
        agentBar: {
            flexDirection: 'row',
            alignItems: 'flex-end',
            backgroundColor: changeOpacity(theme.centerChannelColor, 0.07),
            borderRadius: 26,
            padding: 4,
            gap: 4,
        },
        actionsContainer: {
            display: 'flex',
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center',
            overflow: 'visible',
            paddingBottom: Platform.select({
                ios: 1,
                android: 2,
            }),
        },
        inputContainer: {
            flex: 1,
            flexDirection: 'column',
            overflow: 'visible',
        },
        inputContentContainer: {
            alignItems: 'stretch',
            overflow: 'visible',
            paddingTop: Platform.select({
                ios: 7,
                android: 0,
            }),
        },
        inputWrapper: {
            alignItems: 'flex-end',
            flexDirection: 'row',
            justifyContent: 'center',
            overflow: 'visible',
            paddingBottom: 2,
            backgroundColor: skin?.inputBg || theme.centerChannelBg,
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: skin?.inputBorder || changeOpacity(theme.centerChannelColor, 0.20),
            borderTopLeftRadius: skin?.inputRadius ?? 12,
            borderTopRightRadius: skin?.inputRadius ?? 12,
        },
        voiceNoticeContainer: {
            paddingHorizontal: 14,
            paddingVertical: 5,
            backgroundColor: theme.centerChannelBg,
        },
        voiceNoticeText: {
            color: changeOpacity(theme.centerChannelColor, 0.72),
            ...typography('Body', 75, 'Regular'),
        },
        voiceNoticeError: {
            color: theme.errorTextColor,
        },
        postPriorityLabel: {
            marginLeft: 12,
            marginTop: Platform.select({
                ios: 3,
                android: 10,
            }),
        },
    };
});

function DraftInput({
    testID,
    channelId,
    channelType,
    channelName,
    currentUserId,
    canShowPostPriority,
    files,
    maxMessageLength,
    rootId = '',
    value,
    uploadFileError,
    sendMessage,
    canSend,
    updateValue,
    addFiles,
    updateCursorPosition,
    cursorPosition,
    updatePostInputTop,
    postPriority,
    updatePostPriority,
    updatePostBoRStatus,
    persistentNotificationInterval,
    persistentNotificationMaxRecipients,
    setIsFocused,
    scheduledPostsEnabled,
    postBoRConfig,
    location,
    canUploadFiles = false,
    canUploadFilesByPolicy = true,
    maxFileSize = 0,
    onPostCreated,
}: Props) {
    const intl = useIntl();
    const serverUrl = useServerUrl();
    const isAgentConversation = Boolean(useAgentConversation());
    const theme = useTheme();
    const isTablet = useIsTablet();
    const currentScreen = useCurrentScreen();
    const currentCall = useCurrentCall();
    const [layoutHeight, setLayoutHeight] = React.useState(0);
    const {bottom} = useSafeAreaInsets();
    const {inputRef, stateContext, blurAndDismissKeyboard} = useKeyboardState();
    const voiceDragX = useSharedValue(0);
    const voiceDragY = useSharedValue(0);

    const voiceRecorder = useVoiceRecorder({
        channelId,
        rootId,
        currentUserId,
        maxFileSize,
        onPostCreated,
    });

    const focus = useCallback(() => {
        inputRef.current?.focus();

        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const edges = useMemo<Edge[]>(() => {
        if (isTablet && currentScreen === Screens.CHANNEL_LIST) {
            return ['left', 'right'];
        }

        return SAFE_AREA_VIEW_EDGES;
    }, [isTablet, currentScreen]);

    const handleLayout = useCallback((e: LayoutChangeEvent) => {
        const {height} = e.nativeEvent.layout;
        setLayoutHeight(height);

        // Android tracks the input top from the keyboard animation instead, see below.
        if (Platform.OS === 'ios') {
            updatePostInputTop(height + bottom);
        }
    }, [bottom, updatePostInputTop]);

    // Render
    const postInputTestID = `${testID}.post.input`;
    const quickActionsTestID = `${testID}.quick_actions`;
    const sendActionTestID = `${testID}.send_action`;
    const style = getStyleSheet(theme);

    const {persistentNotificationsEnabled, noMentionsError, mentionsList} = usePersistentNotificationProps({
        value,
        channelType,
        postPriority,
    });

    const handleSendMessage = useCallback(async (schedulingInfoParam?: SchedulingInfo) => {
        const schedulingInfo = (schedulingInfoParam && 'scheduled_at' in schedulingInfoParam) ? schedulingInfoParam : undefined;

        if (persistentNotificationsEnabled) {
            const sendMessageWithScheduledPost = () => sendMessage(schedulingInfo);
            await persistentNotificationsConfirmation(serverUrl, value, mentionsList, intl, sendMessageWithScheduledPost, persistentNotificationMaxRecipients, persistentNotificationInterval, currentUserId, channelName, channelType);
            return Promise.resolve();
        }
        return sendMessage(schedulingInfo);
    }, [persistentNotificationsEnabled, serverUrl, value, mentionsList, intl, sendMessage, persistentNotificationMaxRecipients, persistentNotificationInterval, currentUserId, channelName, channelType]);

    const handleShowScheduledPostOptions = useCallback(async () => {
        if (!scheduledPostsEnabled) {
            return;
        }

        await blurAndDismissKeyboard();
        CallbackStore.setCallback<((schedulingInfo: SchedulingInfo) => Promise<void | {data?: boolean; error?: unknown}>)>(handleSendMessage);
        navigateToScreen(Screens.SCHEDULED_POST_OPTIONS, {hasFiles: files.length > 0});
    }, [blurAndDismissKeyboard, files.length, handleSendMessage, scheduledPostsEnabled]);

    const sendActionDisabled = !canSend || noMentionsError;
    const isDraftEmptyForVoice = value.trim().length === 0 && files.length === 0;
    const showVoiceRecordButton = Boolean(
        !isAgentConversation &&
        canUploadFiles &&
        canUploadFilesByPolicy &&
        !postBoRConfig?.enabled &&
        (isDraftEmptyForVoice || voiceRecorder.phase === 'holding'),
    );
    const voiceRecordTestID = `${testID}.voice_record_action`;
    const voiceBarTestID = `${testID}.voice_recording_bar`;
    useAnimatedReaction(
        () => stateContext.postInputTranslateY.value,
        (translateY) => {
            if (Platform.OS === 'android') {
                scheduleOnRN(updatePostInputTop, layoutHeight + translateY + (2 * bottom));
            }
        },
        [layoutHeight, updatePostInputTop, bottom, stateContext.postInputTranslateY],
    );

    const postInput = (
        <PostInput
            testID={postInputTestID}
            isAgentConversation={isAgentConversation}
            channelId={channelId}
            maxMessageLength={maxMessageLength}
            rootId={rootId}
            cursorPosition={cursorPosition}
            updateCursorPosition={updateCursorPosition}
            updateValue={updateValue}
            value={value}
            addFiles={addFiles}
            sendMessage={handleSendMessage}
            setIsFocused={setIsFocused}
        />
    );

    return (
        <>
            <RewritingIndicator/>
            <Typing
                channelId={channelId}
                rootId={rootId}
            />
            {Boolean(voiceRecorder.notice) && (
                <View style={style.voiceNoticeContainer}>
                    <Text
                        style={[style.voiceNoticeText, voiceRecorder.notice?.isError && style.voiceNoticeError]}
                        testID={`${testID}.voice_notice`}
                    >
                        {voiceRecorder.notice?.text}
                    </Text>
                </View>
            )}
            <SafeAreaView
                edges={edges}
                onLayout={handleLayout}
                style={isAgentConversation ? style.agentWrapper : style.inputWrapper}
                testID={testID}
            >
                <ScrollView
                    style={style.inputContainer}
                    contentContainerStyle={isAgentConversation ? undefined : style.inputContentContainer}
                    keyboardShouldPersistTaps={'always'}
                    scrollEnabled={false}
                    showsVerticalScrollIndicator={false}
                    showsHorizontalScrollIndicator={false}
                    pinchGestureEnabled={false}
                    overScrollMode={'never'}
                    disableScrollViewPanResponder={true}
                >
                    <Header
                        noMentionsError={noMentionsError}
                        postPriority={postPriority}
                        postBoRConfig={postBoRConfig}
                    />
                    {!isAgentConversation && postInput}
                    <Uploads
                        currentUserId={currentUserId}
                        files={files}
                        uploadFileError={uploadFileError}
                        channelId={channelId}
                        rootId={rootId}
                    />
                    <View style={isAgentConversation ? style.agentBar : style.actionsContainer}>
                        {voiceRecorder.isActive ? (
                            <VoiceRecordingBar
                                testID={voiceBarTestID}
                                phase={voiceRecorder.phase}
                                elapsedMs={voiceRecorder.elapsedMs}
                                liveLevels={voiceRecorder.liveLevels}
                                dragX={voiceDragX}
                                canResume={voiceRecorder.canResume}
                                onPause={voiceRecorder.pauseRecording}
                                onResume={voiceRecorder.resumeRecording}
                                onCancel={voiceRecorder.cancelRecording}
                                onSend={voiceRecorder.finishAndSend}
                            />
                        ) : (
                            <QuickActions
                                testID={quickActionsTestID}
                                attachmentOnly={isAgentConversation}
                                channelId={channelId}
                                fileCount={files.length}
                                addFiles={addFiles}
                                updateValue={updateValue}
                                value={value}
                                postPriority={postPriority}
                                updatePostPriority={updatePostPriority}
                                canShowPostPriority={canShowPostPriority}
                                postBoRConfig={postBoRConfig}
                                updatePostBoRStatus={updatePostBoRStatus}
                                focus={focus}
                                location={location}
                            />
                        )}
                        {isAgentConversation && (
                            <View style={style.inputContainer}>{postInput}</View>
                        )}
                        {(!voiceRecorder.isActive || voiceRecorder.phase === 'holding') && (
                            showVoiceRecordButton ? (
                                <VoiceRecordButton
                                    testID={voiceRecordTestID}
                                    phase={voiceRecorder.phase}
                                    disabled={Boolean(currentCall)}
                                    dragX={voiceDragX}
                                    dragY={voiceDragY}
                                    onStartHold={voiceRecorder.startHold}
                                    onStartLocked={voiceRecorder.startLocked}
                                    onLock={voiceRecorder.lockRecording}
                                    onCancel={voiceRecorder.cancelRecording}
                                    onReleaseSend={voiceRecorder.finishAndSend}
                                />
                            ) : (
                                <SendAction
                                    testID={sendActionTestID}
                                    compact={isAgentConversation}
                                    disabled={sendActionDisabled}
                                    sendMessage={handleSendMessage}
                                    showScheduledPostOptions={handleShowScheduledPostOptions}
                                    scheduledPostEnabled={scheduledPostsEnabled}
                                />
                            )
                        )}
                    </View>
                </ScrollView>
            </SafeAreaView>
        </>
    );
}

export default DraftInput;
