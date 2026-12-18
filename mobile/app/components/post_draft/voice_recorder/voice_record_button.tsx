// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {memo, useCallback, useMemo} from 'react';
import {useIntl} from 'react-intl';
import {type AccessibilityActionEvent, Platform, View} from 'react-native';
import {Gesture, GestureDetector} from 'react-native-gesture-handler';
import Animated, {
    useAnimatedStyle,
    useSharedValue,
    withSpring,
    type SharedValue,
} from 'react-native-reanimated';
import {scheduleOnRN} from 'react-native-worklets';

import CompassIcon from '@components/compass_icon';
import {useTheme} from '@context/theme';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';

import type {VoiceRecorderPhase} from '@hooks/use_voice_recorder';

export const VOICE_LOCK_THRESHOLD = 60;
export const VOICE_CANCEL_THRESHOLD = 95;

type Props = {
    testID?: string;
    phase: VoiceRecorderPhase;
    disabled: boolean;
    dragX: SharedValue<number>;
    dragY: SharedValue<number>;
    onStartHold: () => void;
    onStartLocked: () => void;
    onLock: () => void;
    onCancel: () => void;
    onReleaseSend: () => void;
};

const getStyleSheet = makeStyleSheetFromTheme((theme) => ({
    wrapper: {
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 8,
        zIndex: 20,
    },
    button: {
        width: 40,
        height: 32,
        borderRadius: 4,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        alignItems: 'center',
        justifyContent: 'center',
    },
    buttonDisabled: {
        opacity: 0.4,
    },
    buttonHolding: {
        width: 48,
        height: 48,
        borderRadius: 24,
        backgroundColor: theme.buttonBg,
        shadowColor: '#000',
        shadowOffset: {width: 0, height: 4},
        shadowOpacity: 0.25,
        shadowRadius: 8,
        elevation: 6,
    },
    lockPill: {
        position: 'absolute',
        bottom: 62,
        width: 38,
        height: 58,
        borderRadius: 19,
        backgroundColor: theme.centerChannelBg,
        borderWidth: 1,
        borderColor: changeOpacity(theme.centerChannelColor, 0.18),
        alignItems: 'center',
        justifyContent: 'center',
        shadowColor: '#000',
        shadowOffset: {width: 0, height: 4},
        shadowOpacity: 0.2,
        shadowRadius: 8,
        elevation: 6,
    },
}));

const VoiceRecordButton = ({
    testID,
    phase,
    disabled,
    dragX,
    dragY,
    onStartHold,
    onStartLocked,
    onLock,
    onCancel,
    onReleaseSend,
}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);

    const isHolding = phase === 'holding';
    const gestureActive = useSharedValue(false);
    const gestureResolved = useSharedValue(false);
    const axisLock = useSharedValue(0); // 0 = none, 1 = horizontal (cancel), 2 = vertical (lock)

    const panGesture = useMemo(() => {
        const pan = Gesture.Pan();
        if (Platform.OS === 'ios') {
            // UIKit only checks minDistance on movement. Activate on touch-down
            // so releasing a stationary hold ends the pan successfully.
            pan.activateAfterLongPress(0);
        }
        return pan.
            enabled(!disabled && (phase === 'idle' || phase === 'holding')).
            minDistance(0).
            shouldCancelWhenOutside(false).
            onBegin(() => {
                'worklet';
                gestureActive.value = true;
                gestureResolved.value = false;
                axisLock.value = 0;
                dragX.value = 0;
                dragY.value = 0;
                scheduleOnRN(onStartHold);
            }).
            onUpdate((e) => {
                'worklet';
                if (!gestureActive.value || gestureResolved.value) {
                    return;
                }

                if (axisLock.value === 0 && (Math.abs(e.translationX) > 10 || Math.abs(e.translationY) > 10)) {
                    if (e.translationY < -Math.abs(e.translationX) * 0.85) {
                        axisLock.value = 2;
                    } else if (e.translationX < -Math.abs(e.translationY) * 0.85) {
                        axisLock.value = 1;
                    }
                }

                const dx = axisLock.value === 2 ? 0 : Math.min(0, e.translationX);
                const dy = axisLock.value === 1 ? 0 : Math.min(0, e.translationY);
                dragX.value = dx;
                dragY.value = dy;

                if (dy <= -VOICE_LOCK_THRESHOLD) {
                    gestureResolved.value = true;
                    dragX.value = withSpring(0);
                    dragY.value = withSpring(0);
                    scheduleOnRN(onLock);
                } else if (dx <= -VOICE_CANCEL_THRESHOLD) {
                    gestureResolved.value = true;
                    dragX.value = withSpring(0);
                    dragY.value = withSpring(0);
                    scheduleOnRN(onCancel);
                }
            }).
            onFinalize((_e, success) => {
                'worklet';
                const wasResolved = gestureResolved.value;
                const wasActive = gestureActive.value;
                gestureActive.value = false;
                gestureResolved.value = true;
                axisLock.value = 0;
                dragX.value = withSpring(0);
                dragY.value = withSpring(0);

                if (wasActive && !wasResolved) {
                    if (success) {
                        scheduleOnRN(onReleaseSend);
                    } else {
                        scheduleOnRN(onCancel);
                    }
                }
            });
    }, [axisLock, disabled, dragX, dragY, gestureActive, gestureResolved, onCancel, onLock, onReleaseSend, onStartHold, phase]);

    const micAnimatedStyle = useAnimatedStyle(() => {
        if (!isHolding) {
            return {transform: [{translateX: 0}, {translateY: 0}, {scale: 1}]};
        }
        return {
            transform: [
                {translateX: dragX.value * 0.3},
                {translateY: dragY.value * 0.4},
                {scale: 1.15},
            ],
        };
    }, [isHolding]);

    const lockPillAnimatedStyle = useAnimatedStyle(() => {
        const progress = Math.min(1, Math.abs(dragY.value) / VOICE_LOCK_THRESHOLD);
        return {
            transform: [
                {translateY: dragY.value * 0.45},
                {scale: 1 + (progress * 0.14)},
            ],
            opacity: isHolding ? 1 : 0,
        };
    }, [isHolding]);

    const accessibilityActions = useMemo(() => ([
        {
            name: 'activate',
            label: intl.formatMessage({
                id: 'mobile.voice_note.start_hands_free',
                defaultMessage: 'Start hands-free voice recording',
            }),
        },
    ]), [intl]);

    const startHandsFree = useCallback(() => {
        if (!disabled && phase === 'idle') {
            onStartLocked();
        }
    }, [disabled, onStartLocked, phase]);

    const handleAccessibilityAction = useCallback((event: AccessibilityActionEvent) => {
        if (event.nativeEvent.actionName === 'activate') {
            startHandsFree();
        }
    }, [startHandsFree]);

    return (
        <View style={styles.wrapper}>
            {isHolding && (
                <Animated.View
                    pointerEvents='none'
                    style={[styles.lockPill, lockPillAnimatedStyle]}
                    testID={`${testID}.lock_pill`}
                >
                    <CompassIcon
                        name='lock-outline'
                        size={18}
                        color={theme.buttonBg}
                    />
                    <CompassIcon
                        name='chevron-up'
                        size={16}
                        color={changeOpacity(theme.centerChannelColor, 0.56)}
                    />
                </Animated.View>
            )}
            <GestureDetector gesture={panGesture}>
                <Animated.View
                    accessible={true}
                    accessibilityRole='button'
                    accessibilityLabel={intl.formatMessage({
                        id: 'mobile.voice_note.record_button',
                        defaultMessage: 'Hold to record a voice message, slide up to lock',
                    })}
                    accessibilityActions={accessibilityActions}
                    onAccessibilityAction={handleAccessibilityAction}
                    onAccessibilityTap={startHandsFree}
                    testID={testID}
                    style={[
                        styles.button,
                        disabled && styles.buttonDisabled,
                        isHolding && styles.buttonHolding,
                        micAnimatedStyle,
                    ]}
                >
                    <CompassIcon
                        name='microphone-outline'
                        size={isHolding ? 24 : 20}
                        color={isHolding ? theme.buttonColor : changeOpacity(theme.centerChannelColor, 0.72)}
                    />
                </Animated.View>
            </GestureDetector>
        </View>
    );
};

export default memo(VoiceRecordButton);
