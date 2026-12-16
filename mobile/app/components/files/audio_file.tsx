// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {useIntl} from 'react-intl';
import {
    View,
    Pressable,
    TouchableOpacity,
    Text,
    TouchableWithoutFeedback,
    type GestureResponderEvent,
    type LayoutChangeEvent,
} from 'react-native';
import Video, {type OnLoadData, type OnProgressData, type OnVideoErrorData, type VideoRef} from 'react-native-video';

import {buildFileUrl} from '@actions/remote/file';
import {useServerUrl} from '@context/server';
import {useTheme} from '@context/theme';
import {useDownloadFileAndPreview} from '@hooks/files';
import {getServerCredentials} from '@init/credentials';
import VoiceAudioStore from '@store/voice_audio_store';
import {alertDownloadDocumentDisabled, alertOnlyPDFSupported} from '@utils/document';
import {
    VOICE_NOTE_WAVEFORM_BARS,
    formatVoiceDuration,
    generateFallbackWaveform,
    type VoiceMessageMeta,
    type VoicePlaybackRate,
} from '@utils/file/voice_note';
import {logDebug} from '@utils/log';
import {changeOpacity, makeStyleSheetFromTheme} from '@utils/theme';
import {typography} from '@utils/typography';

import CompassIcon from '../compass_icon';
import FormattedText from '../formatted_text';

type Props = {
    file: FileInfo;
    voiceMeta?: VoiceMessageMeta;
    canDownloadFiles: boolean;
    enableSecureFilePreview: boolean;
}

const getStyleSheet = makeStyleSheetFromTheme((theme: Theme) => ({
    audioFileWrapper: {
        position: 'relative',
        borderColor: changeOpacity(theme.centerChannelColor, 0.16),
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.04),
        borderRadius: 12,
        borderWidth: 1,
        paddingHorizontal: 12,
        paddingVertical: 10,
        overflow: 'hidden',
        flexDirection: 'row',
        gap: 10,
        alignItems: 'center',
    },
    playButton: {
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: theme.buttonBg,
        borderRadius: 20,
        width: 40,
        height: 40,
    },
    playIcon: {
        color: theme.buttonColor,
    },
    body: {
        flex: 1,
        gap: 6,
    },
    waveformContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        height: 28,
        gap: 2,
    },
    waveformBar: {
        flex: 1,
        minWidth: 2,
        borderRadius: 2,
        backgroundColor: changeOpacity(theme.centerChannelColor, 0.24),
    },
    waveformBarPlayed: {
        backgroundColor: theme.buttonBg,
    },
    metaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    timerText: {
        color: changeOpacity(theme.centerChannelColor, 0.72),
        fontVariant: ['tabular-nums'],
        ...typography('Body', 75, 'SemiBold'),
    },
    controlsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    speedButton: {
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: changeOpacity(theme.buttonBg, 0.12),
        borderRadius: 10,
        minWidth: 38,
        paddingHorizontal: 7,
        paddingVertical: 2,
    },
    speedText: {
        color: theme.buttonBg,
        fontVariant: ['tabular-nums'],
        ...typography('Body', 50, 'SemiBold'),
    },
    downloadIcon: {
        color: changeOpacity(theme.centerChannelColor, 0.56),
    },
    errorRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    errorText: {
        color: theme.errorTextColor,
        ...typography('Body', 75, 'Regular'),
    },
    retryText: {
        color: theme.buttonBg,
        ...typography('Body', 75, 'SemiBold'),
    },
    hiddenVideo: {
        width: 0,
        height: 0,
    },
}));

const AudioFile = ({file, voiceMeta, canDownloadFiles, enableSecureFilePreview}: Props) => {
    const intl = useIntl();
    const serverUrl = useServerUrl();
    const theme = useTheme();
    const style = getStyleSheet(theme);
    const playerId = useId();
    const videoRef = useRef<VideoRef>(null);

    const [hasPaused, setHasPaused] = useState<boolean>(true);
    const [hasActivated, setHasActivated] = useState<boolean>(false);
    const [hasError, setHasError] = useState<boolean>(false);
    const [reloadKey, setReloadKey] = useState<number>(0);
    const [progress, setProgress] = useState<number>(0);
    const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
    const [durationSec, setDurationSec] = useState<number>(voiceMeta?.duration_ms ? voiceMeta.duration_ms / 1000 : 0);
    const [waveformWidth, setWaveformWidth] = useState<number>(0);
    const [authHeaders, setAuthHeaders] = useState<Record<string, string> | undefined>(undefined);
    const [playbackRate, setPlaybackRate] = useState<VoicePlaybackRate>(VoiceAudioStore.getPlaybackRate());
    const [isRecordingVoice, setIsRecordingVoice] = useState<boolean>(VoiceAudioStore.isRecording());
    const pendingSeekSecRef = useRef<number | null>(null);

    const resolvedUri = useMemo(() => {
        if (file.localPath) {
            return file.localPath;
        }
        if (file.uri) {
            return file.uri;
        }
        if (file.id && serverUrl) {
            return buildFileUrl(serverUrl, file.id);
        }
        return undefined;
    }, [file.id, file.localPath, file.uri, serverUrl]);

    const isRemoteUri = Boolean(resolvedUri && /^https?:\/\//i.test(resolvedUri));

    const bars = useMemo(() => {
        if (voiceMeta?.waveform?.length) {
            return voiceMeta.waveform;
        }
        return generateFallbackWaveform(file.id || file.name || 'audio', VOICE_NOTE_WAVEFORM_BARS);
    }, [file.id, file.name, voiceMeta?.waveform]);

    // Sync duration if voiceMeta arrives later
    useEffect(() => {
        if (voiceMeta?.duration_ms && durationSec === 0) {
            setDurationSec(voiceMeta.duration_ms / 1000);
        }
    }, [durationSec, voiceMeta?.duration_ms]);

    // Resolve Bearer auth header for remote URLs so Android & token-auth servers stream audio reliably
    useEffect(() => {
        let cancelled = false;
        if (!isRemoteUri || !serverUrl) {
            setAuthHeaders(undefined);
            return () => {
                cancelled = true;
            };
        }
        getServerCredentials(serverUrl).then((cred) => {
            if (!cancelled && cred?.token) {
                setAuthHeaders({Authorization: `Bearer ${cred.token}`});
            }
        }).catch(() => {
            // Fall back to cookie auth if credentials unavailable
        });
        return () => {
            cancelled = true;
        };
    }, [isRemoteUri, serverUrl]);

    // Subscribe to global VoiceAudioStore (single active player, shared speed, iOS recording session lock)
    useEffect(() => {
        const activeSub = VoiceAudioStore.observeActivePlayerId().subscribe((activeId) => {
            if (activeId !== playerId) {
                setHasPaused(true);
            }
        });
        const rateSub = VoiceAudioStore.observePlaybackRate().subscribe(setPlaybackRate);
        const recSub = VoiceAudioStore.observeRecording().subscribe((recording) => {
            setIsRecordingVoice(recording);
            if (recording) {
                setHasPaused(true);
            }
        });

        return () => {
            activeSub.unsubscribe();
            rateSub.unsubscribe();
            recSub.unsubscribe();
            if (VoiceAudioStore.getActivePlayerId() === playerId) {
                VoiceAudioStore.setActivePlayerId(null);
            }
        };
    }, [playerId]);

    const source = useMemo(() => {
        if (!resolvedUri) {
            return undefined;
        }
        if (isRemoteUri && authHeaders) {
            return {uri: resolvedUri, headers: authHeaders};
        }
        return {uri: resolvedUri};
    }, [authHeaders, isRemoteUri, resolvedUri]);

    const {toggleDownloadAndPreview} = useDownloadFileAndPreview(enableSecureFilePreview);

    const onPlayPress = useCallback(() => {
        if (isRecordingVoice || !source) {
            return;
        }
        if (hasPaused) {
            if (hasError) {
                setHasError(false);
                setReloadKey((k) => k + 1);
            }
            setHasActivated(true);
            VoiceAudioStore.setActivePlayerId(playerId);
            setHasPaused(false);
        } else {
            setHasPaused(true);
            if (VoiceAudioStore.getActivePlayerId() === playerId) {
                VoiceAudioStore.setActivePlayerId(null);
            }
        }
    }, [hasError, hasPaused, isRecordingVoice, playerId, source]);

    const onRetryPress = useCallback(() => {
        if (isRecordingVoice || !source) {
            return;
        }
        setHasError(false);
        setReloadKey((k) => k + 1);
        setHasActivated(true);
        VoiceAudioStore.setActivePlayerId(playerId);
        setHasPaused(false);
    }, [isRecordingVoice, playerId, source]);

    const onSpeedPress = useCallback(() => {
        VoiceAudioStore.cyclePlaybackRate();
    }, []);

    const onDownloadPress = useCallback(async () => {
        if (enableSecureFilePreview) {
            alertOnlyPDFSupported(intl);
            return;
        }

        if (!canDownloadFiles) {
            alertDownloadDocumentDisabled(intl);
            return;
        }

        toggleDownloadAndPreview(file);
    }, [enableSecureFilePreview, canDownloadFiles, toggleDownloadAndPreview, file, intl]);

    const onLoad = useCallback((loadData: OnLoadData) => {
        if (Number.isFinite(loadData.duration) && loadData.duration > 0) {
            setDurationSec(loadData.duration);
        }
        if (pendingSeekSecRef.current !== null && videoRef.current) {
            const target = loadData.duration > 0 ? Math.min(loadData.duration, pendingSeekSecRef.current) : pendingSeekSecRef.current;
            pendingSeekSecRef.current = null;
            videoRef.current.seek(target);
            setCurrentTimeSec(target);
            if (loadData.duration > 0) {
                setProgress(Math.max(0, Math.min(1, target / loadData.duration)));
            }
        }
    }, []);

    const onProgress = useCallback((progressData: OnProgressData) => {
        if (hasPaused) {
            return;
        }
        const {currentTime, seekableDuration, playableDuration} = progressData;
        const effectiveDuration = durationSec > 0 ? durationSec : (seekableDuration || playableDuration || 0);
        setCurrentTimeSec(currentTime);
        if (effectiveDuration > 0) {
            setProgress(Math.max(0, Math.min(1, currentTime / effectiveDuration)));
        }
    }, [durationSec, hasPaused]);

    const onEnd = useCallback(() => {
        if (videoRef.current) {
            videoRef.current.seek(0);
        }
        setHasPaused(true);
        setProgress(0);
        setCurrentTimeSec(0);
        if (VoiceAudioStore.getActivePlayerId() === playerId) {
            VoiceAudioStore.setActivePlayerId(null);
        }
    }, [playerId]);

    const onError = useCallback(({error}: OnVideoErrorData) => {
        setHasError(true);
        setHasPaused(true);
        logDebug((error && typeof error === 'object' && 'errorString' in error) ? error.errorString : error);
    }, []);

    const onWaveformLayout = useCallback((e: LayoutChangeEvent) => {
        setWaveformWidth(e.nativeEvent.layout.width);
    }, []);

    const seekAtLocationX = useCallback((locationX: number) => {
        if (waveformWidth <= 0) {
            return;
        }
        const ratio = Math.max(0, Math.min(1, locationX / waveformWidth));
        setProgress(ratio);
        if (durationSec > 0) {
            const nextSec = ratio * durationSec;
            setCurrentTimeSec(nextSec);
            if (videoRef.current) {
                pendingSeekSecRef.current = null;
                videoRef.current.seek(nextSec);
            } else {
                pendingSeekSecRef.current = nextSec;
            }
        }
    }, [durationSec, waveformWidth]);

    const handleWaveformTouch = useCallback((e: GestureResponderEvent) => {
        e.stopPropagation();
        seekAtLocationX(e.nativeEvent.locationX);
    }, [seekAtLocationX]);

    const onAudioFocusChanged = useCallback(({hasAudioFocus}: {hasAudioFocus: boolean}) => {
        if (!hasAudioFocus) {
            setHasPaused(true);
        }
    }, []);

    const stopPropagation = useCallback((e: GestureResponderEvent) => {
        e.stopPropagation();
    }, []);

    const displayTime = (!hasPaused || currentTimeSec > 0) ?
        formatVoiceDuration(currentTimeSec * 1000) :
        formatVoiceDuration(durationSec * 1000);

    // Unmount <Video> while recording so react-native-video does not hijack AVAudioSession on iOS.
    const shouldRenderVideo = !isRecordingVoice && hasActivated && Boolean(source);

    return (
        <TouchableWithoutFeedback onPress={stopPropagation}>
            <View
                style={style.audioFileWrapper}
                testID={`audio-file-${file.id}`}
            >
                <TouchableOpacity
                    style={style.playButton}
                    onPress={onPlayPress}
                    testID={`audio-file-play-${file.id}`}
                    accessibilityRole='button'
                    accessibilityLabel={hasPaused ? intl.formatMessage({
                        id: 'mobile.voice_note.play',
                        defaultMessage: 'Play voice message',
                    }) : intl.formatMessage({
                        id: 'mobile.voice_note.pause_playback',
                        defaultMessage: 'Pause voice message',
                    })}
                >
                    <CompassIcon
                        name={hasPaused ? 'play' : 'pause'}
                        size={22}
                        style={style.playIcon}
                    />
                </TouchableOpacity>

                {shouldRenderVideo && (
                    <Video
                        key={reloadKey}
                        ref={videoRef}
                        source={source}
                        paused={hasPaused}
                        rate={playbackRate}
                        ignoreSilentSwitch='ignore'
                        disableFocus={false}
                        style={style.hiddenVideo}
                        onLoad={onLoad}
                        onProgress={onProgress}
                        onError={onError}
                        onEnd={onEnd}
                        onAudioFocusChanged={onAudioFocusChanged}
                    />
                )}

                <View style={style.body}>
                    {hasError ? (
                        <View style={style.errorRow}>
                            <FormattedText
                                id='audio.loading_error'
                                defaultMessage='Error loading audio.'
                                style={style.errorText}
                            />
                            <Pressable onPress={onRetryPress}>
                                <FormattedText
                                    id='mobile.voice_note.retry'
                                    defaultMessage='Retry'
                                    style={style.retryText}
                                />
                            </Pressable>
                        </View>
                    ) : (
                        <View
                            style={style.waveformContainer}
                            pointerEvents='box-only'
                            onLayout={onWaveformLayout}
                            onStartShouldSetResponder={() => true}
                            onMoveShouldSetResponder={() => true}
                            onResponderGrant={handleWaveformTouch}
                            onResponderMove={handleWaveformTouch}
                            testID={`audio-file-waveform-${file.id}`}
                        >
                            {bars.map((height, idx) => {
                                const barRatio = (idx + 0.5) / Math.max(1, bars.length);
                                const isPlayed = progress > 0 && barRatio <= progress;
                                return (
                                    <View
                                        key={idx}
                                        style={[
                                            style.waveformBar,
                                            isPlayed && style.waveformBarPlayed,
                                            {height: `${Math.max(16, Math.min(100, height))}%`},
                                        ]}
                                    />
                                );
                            })}
                        </View>
                    )}

                    <View style={style.metaRow}>
                        <Text
                            style={style.timerText}
                            testID={`audio-file-timer-${file.id}`}
                        >
                            {displayTime}
                        </Text>

                        <View style={style.controlsRow}>
                            <Pressable
                                style={style.speedButton}
                                onPress={onSpeedPress}
                                hitSlop={6}
                                testID={`audio-file-speed-${file.id}`}
                                accessibilityRole='button'
                                accessibilityLabel={intl.formatMessage({
                                    id: 'audio.playback_speed',
                                    defaultMessage: 'Playback speed',
                                })}
                            >
                                <Text style={style.speedText}>{`${playbackRate}×`}</Text>
                            </Pressable>

                            {!enableSecureFilePreview && (
                                <TouchableOpacity
                                    onPress={onDownloadPress}
                                    hitSlop={6}
                                >
                                    <CompassIcon
                                        name='download-outline'
                                        size={20}
                                        style={style.downloadIcon}
                                    />
                                </TouchableOpacity>
                            )}
                        </View>
                    </View>
                </View>
            </View>
        </TouchableWithoutFeedback>
    );
};

export default AudioFile;
