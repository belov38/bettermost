// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {memo, useEffect} from 'react';
import {useIntl} from 'react-intl';
import {ActivityIndicator, Text, TouchableOpacity, View} from 'react-native';
import Animated, {
    useAnimatedStyle,
    useSharedValue,
    withRepeat,
    withSequence,
    withTiming,
    type SharedValue,
} from 'react-native-reanimated';

import CompassIcon from '@components/compass_icon';
import {useTheme} from '@context/theme';
import {formatVoiceDuration} from '@utils/file/voice_note';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import {VOICE_CANCEL_THRESHOLD} from './voice_record_button';

import type {VoiceRecorderPhase} from '@hooks/use_voice_recorder';

type Props = {
    testID?: string;
    phase: VoiceRecorderPhase;
    elapsedMs: number;
    liveLevels: number[];
    dragX: SharedValue<number>;
    canResume?: boolean;
    onPause: () => void;
    onResume: () => void;
    onCancel: () => void;
    onSend: () => void;
};

const getStyleSheet = makeStyleSheetFromTheme((theme) => ({
    container: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 10,
        minHeight: 48,
        gap: 8,
    },
    left: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    dot: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: theme.errorTextColor,
    },
    dotPaused: {
        opacity: 0.4,
    },
    timer: {
        color: theme.centerChannelColor,
        fontVariant: ['tabular-nums'],
        minWidth: 38,
        ...typography('Body', 100, 'SemiBold'),
    },
    center: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        overflow: 'hidden',
    },
    waveform: {
        flex: 1,
        overflow: 'hidden',
        flexDirection: 'row',
        alignItems: 'center',
        height: 28,
        gap: 2,
    },
    bar: {
        flex: 1,
        minWidth: 2,
        maxWidth: 4,
        borderRadius: 2,
        backgroundColor: changeOpacity(theme.buttonBg, 0.7),
    },
    slideHint: {
        flexDirection: 'row',
        flexShrink: 1,
        alignItems: 'center',
        gap: 2,
    },
    slideHintText: {
        flexShrink: 1,
        color: changeOpacity(theme.centerChannelColor, 0.64),
        ...typography('Body', 75, 'Regular'),
    },
    right: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    iconBtn: {
        width: 34,
        height: 34,
        borderRadius: 17,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.08),
        alignItems: 'center',
        justifyContent: 'center',
    },
    resumeBtn: {
        backgroundColor: changeOpacity(theme.errorTextColor, 0.14),
    },
    sendBtn: {
        width: 38,
        height: 38,
        borderRadius: 19,
        backgroundColor: theme.buttonBg,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));

const VoiceRecordingBar = ({
    testID,
    phase,
    elapsedMs,
    liveLevels,
    dragX,
    canResume = true,
    onPause,
    onResume,
    onCancel,
    onSend,
}: Props) => {
    const intl = useIntl();
    const theme = useTheme();
    const styles = getStyleSheet(theme);

    const dotOpacity = useSharedValue(1);

    useEffect(() => {
        if (phase === 'holding' || phase === 'locked') {
            dotOpacity.value = withRepeat(
                withSequence(
                    withTiming(0.25, {duration: 500}),
                    withTiming(1, {duration: 500}),
                ),
                -1,
                false,
            );
        } else {
            dotOpacity.value = 0.4;
        }
    }, [dotOpacity, phase]);

    const dotStyle = useAnimatedStyle(() => ({
        opacity: dotOpacity.value,
    }));

    const slideHintStyle = useAnimatedStyle(() => {
        const progress = Math.min(1, Math.abs(dragX.value) / VOICE_CANCEL_THRESHOLD);
        return {
            transform: [{translateX: dragX.value * 0.5}],
            opacity: Math.max(0.2, 1 - (progress * 0.65)),
        };
    });

    if (phase === 'idle') {
        return null;
    }

    const isHolding = phase === 'holding';
    const isPaused = phase === 'paused';
    const isSending = phase === 'sending';

    return (
        <View
            style={styles.container}
            testID={testID}
        >
            <View style={styles.left}>
                {!isHolding && (
                    <TouchableOpacity
                        style={styles.iconBtn}
                        onPress={onCancel}
                        disabled={isSending}
                        testID={`${testID}.cancel_button`}
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage({
                            id: 'mobile.voice_note.delete',
                            defaultMessage: 'Delete voice recording',
                        })}
                    >
                        <CompassIcon
                            name='trash-can-outline'
                            size={18}
                            color={theme.errorTextColor}
                        />
                    </TouchableOpacity>
                )}

                <Animated.View style={[styles.dot, (isPaused || isSending) && styles.dotPaused, dotStyle]}/>

                <Text
                    style={styles.timer}
                    testID={`${testID}.timer`}
                >
                    {formatVoiceDuration(elapsedMs)}
                </Text>
            </View>

            <View style={styles.center}>
                <View style={styles.waveform}>
                    {liveLevels.map((level, idx) => (
                        <View
                            key={idx}
                            style={[
                                styles.bar,
                                {height: `${Math.max(14, Math.min(100, level))}%`},
                            ]}
                        />
                    ))}
                </View>

                {isHolding && (
                    <Animated.View
                        style={[styles.slideHint, slideHintStyle]}
                        testID={`${testID}.slide_hint`}
                    >
                        <CompassIcon
                            name='chevron-left'
                            size={16}
                            color={changeOpacity(theme.centerChannelColor, 0.64)}
                        />
                        <Text style={styles.slideHintText}>
                            {intl.formatMessage({
                                id: 'mobile.voice_note.slide_to_cancel',
                                defaultMessage: 'Slide to cancel',
                            })}
                        </Text>
                    </Animated.View>
                )}
            </View>

            {!isHolding && (
                <View style={styles.right}>
                    {isPaused ? (
                        canResume && (
                            <TouchableOpacity
                                style={[styles.iconBtn, styles.resumeBtn]}
                                onPress={onResume}
                                disabled={isSending}
                                testID={`${testID}.resume_button`}
                                accessibilityRole='button'
                                accessibilityLabel={intl.formatMessage({
                                    id: 'mobile.voice_note.resume',
                                    defaultMessage: 'Resume recording',
                                })}
                            >
                                <CompassIcon
                                    name='microphone-outline'
                                    size={18}
                                    color={theme.errorTextColor}
                                />
                            </TouchableOpacity>
                        )
                    ) : (
                        <TouchableOpacity
                            style={styles.iconBtn}
                            onPress={onPause}
                            disabled={isSending}
                            testID={`${testID}.pause_button`}
                            accessibilityRole='button'
                            accessibilityLabel={intl.formatMessage({
                                id: 'mobile.voice_note.pause',
                                defaultMessage: 'Pause recording',
                            })}
                        >
                            <CompassIcon
                                name='pause'
                                size={18}
                                color={theme.centerChannelColor}
                            />
                        </TouchableOpacity>
                    )}

                    <TouchableOpacity
                        style={styles.sendBtn}
                        onPress={onSend}
                        disabled={isSending}
                        testID={`${testID}.send_button`}
                        accessibilityRole='button'
                        accessibilityLabel={intl.formatMessage({
                            id: 'mobile.voice_note.send',
                            defaultMessage: 'Send voice message',
                        })}
                    >
                        {isSending ? (
                            <ActivityIndicator
                                size='small'
                                color={theme.buttonColor}
                            />
                        ) : (
                            <CompassIcon
                                name='send'
                                size={18}
                                color={theme.buttonColor}
                            />
                        )}
                    </TouchableOpacity>
                </View>
            )}
        </View>
    );
};

export default memo(VoiceRecordingBar);
