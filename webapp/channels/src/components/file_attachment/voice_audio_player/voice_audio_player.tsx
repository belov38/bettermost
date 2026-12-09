// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {memo, useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {useIntl} from 'react-intl';

import {
    DownloadOutlineIcon,
    PauseIcon,
    PlayIcon,
} from '@mattermost/compass-icons/components';
import type {FileInfo} from '@mattermost/types/files';

import {getFileDownloadUrl, getFileUrl} from 'mattermost-redux/utils/file_utils';

import {
    VOICE_MESSAGE_WAVEFORM_BARS,
    formatVoiceDuration,
    generateFallbackWaveform,
    loadDecodedWaveform,
    voicePlaybackCoordinator,
    type VoiceMessageMeta,
    type VoicePlaybackRate,
} from 'utils/voice_message';

import './voice_audio_player.scss';

type Props = {
    fileInfo: FileInfo;
    voiceMeta?: VoiceMessageMeta;
    canDownloadFiles?: boolean;
    fileActions?: React.ReactNode;
    overrideGenerateFileDownloadUrl?: (fileId: string) => string;
};

const VoiceAudioPlayer = ({
    fileInfo,
    voiceMeta,
    canDownloadFiles = false,
    fileActions,
    overrideGenerateFileDownloadUrl,
}: Props) => {
    const {formatMessage} = useIntl();
    const playerId = useId();
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const waveformRef = useRef<HTMLDivElement | null>(null);
    const scrubbingRef = useRef(false);

    const fileUrl = useMemo(() => getFileUrl(fileInfo.id), [fileInfo.id]);
    const downloadUrl = useMemo(() => {
        if (overrideGenerateFileDownloadUrl) {
            return overrideGenerateFileDownloadUrl(fileInfo.id);
        }
        return getFileDownloadUrl(fileInfo.id);
    }, [fileInfo.id, overrideGenerateFileDownloadUrl]);

    const fallbackBars = useMemo(
        () => generateFallbackWaveform(fileInfo.id || fileInfo.name, VOICE_MESSAGE_WAVEFORM_BARS),
        [fileInfo.id, fileInfo.name],
    );

    const [decodedBars, setDecodedBars] = useState<number[] | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [isBuffering, setIsBuffering] = useState(false);
    const [hasError, setHasError] = useState(false);
    const [currentTimeMs, setCurrentTimeMs] = useState(0);
    const [durationMs, setDurationMs] = useState<number>(voiceMeta?.duration_ms || 0);
    const [playbackRate, setPlaybackRate] = useState<VoicePlaybackRate>(() => voicePlaybackCoordinator.getPlaybackRate());

    const bars = voiceMeta?.waveform || decodedBars || fallbackBars;
    const isVoiceNamed = fileInfo.name.startsWith('voice-message-') || fileInfo.name.startsWith('voice-note-');

    // Sync duration when voiceMeta updates
    useEffect(() => {
        if (voiceMeta?.duration_ms && durationMs === 0) {
            setDurationMs(voiceMeta.duration_ms);
        }
    }, [durationMs, voiceMeta?.duration_ms]);

    // Subscribe to single-active-player coordination & shared playback rate
    useEffect(() => {
        const unsubActive = voicePlaybackCoordinator.subscribeActivePlayer((activeId) => {
            if (activeId !== playerId && audioRef.current && !audioRef.current.paused) {
                audioRef.current.pause();
                setIsPlaying(false);
                setIsBuffering(false);
            }
        });
        const unsubRate = voicePlaybackCoordinator.subscribePlaybackRate((nextRate) => {
            setPlaybackRate(nextRate);
            if (audioRef.current) {
                audioRef.current.playbackRate = nextRate;
            }
        });
        return () => {
            unsubActive();
            unsubRate();
            if (voicePlaybackCoordinator.getActivePlayerId() === playerId) {
                voicePlaybackCoordinator.setActivePlayer(null);
            }
        };
    }, [playerId]);

    const ensureDecodedWaveform = useCallback(() => {
        if (voiceMeta?.waveform || decodedBars) {
            return;
        }
        loadDecodedWaveform(fileInfo.id, fileUrl, VOICE_MESSAGE_WAVEFORM_BARS).then((computed) => {
            if (computed) {
                setDecodedBars(computed);
            }
        });
    }, [decodedBars, fileInfo.id, fileUrl, voiceMeta?.waveform]);

    const togglePlay = useCallback(async (e: React.MouseEvent) => {
        e.stopPropagation();
        const audio = audioRef.current;
        if (!audio) {
            return;
        }

        if (isPlaying) {
            audio.pause();
            setIsPlaying(false);
            setIsBuffering(false);
            if (voicePlaybackCoordinator.getActivePlayerId() === playerId) {
                voicePlaybackCoordinator.setActivePlayer(null);
            }
            return;
        }

        const needsReload = hasError;
        setHasError(false);
        setIsBuffering(true);
        voicePlaybackCoordinator.setActivePlayer(playerId);
        if (needsReload) {
            audio.load();
        }
        audio.playbackRate = playbackRate;
        ensureDecodedWaveform();

        try {
            await audio.play();
            setIsPlaying(true);
            setIsBuffering(false);
        } catch {
            setIsPlaying(false);
            setIsBuffering(false);
            setHasError(true);
            if (voicePlaybackCoordinator.getActivePlayerId() === playerId) {
                voicePlaybackCoordinator.setActivePlayer(null);
            }
        }
    }, [ensureDecodedWaveform, hasError, isPlaying, playbackRate, playerId]);

    const seekToClientX = useCallback((clientX: number) => {
        const audio = audioRef.current;
        const container = waveformRef.current;
        if (!audio || !container) {
            return;
        }

        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) {
            return;
        }

        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const effectiveDurationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationMs / 1000;
        if (effectiveDurationSec > 0) {
            audio.currentTime = ratio * effectiveDurationSec;
            setCurrentTimeMs(ratio * effectiveDurationSec * 1000);
        }
    }, [durationMs]);

    const handleWaveformPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
        e.stopPropagation();
        scrubbingRef.current = true;
        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
            // Ignore in synthetic events
        }
        seekToClientX(e.clientX);
    }, [seekToClientX]);

    const handleWaveformPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
        if (!scrubbingRef.current) {
            return;
        }
        e.stopPropagation();
        seekToClientX(e.clientX);
    }, [seekToClientX]);

    const handleWaveformPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
        if (!scrubbingRef.current) {
            return;
        }
        scrubbingRef.current = false;
        try {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
            }
        } catch {
            // Ignore
        }
    }, []);

    const handleWaveformKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
        const audio = audioRef.current;
        if (!audio) {
            return;
        }
        const effectiveDurationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationMs / 1000;
        if (effectiveDurationSec <= 0) {
            return;
        }
        if (e.key === 'ArrowRight') {
            e.preventDefault();
            const next = Math.min(effectiveDurationSec, audio.currentTime + 5);
            audio.currentTime = next;
            setCurrentTimeMs(next * 1000);
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            const next = Math.max(0, audio.currentTime - 5);
            audio.currentTime = next;
            setCurrentTimeMs(next * 1000);
        }
    }, [durationMs]);

    const handleCycleSpeed = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        voicePlaybackCoordinator.cyclePlaybackRate();
    }, []);

    const progress = durationMs > 0 ? Math.max(0, Math.min(1, currentTimeMs / durationMs)) : 0;
    const displayedDuration = (isPlaying || currentTimeMs > 0) ? `${formatVoiceDuration(currentTimeMs)}${durationMs > 0 ? ` / ${formatVoiceDuration(durationMs)}` : ''}` : formatVoiceDuration(durationMs);

    let playButtonContent: React.ReactNode = (
        <PlayIcon
            size={18}
            color='currentColor'
        />
    );
    if (isBuffering) {
        playButtonContent = <span className='VoiceAudioPlayer__spinner'/>;
    } else if (isPlaying) {
        playButtonContent = (
            <PauseIcon
                size={18}
                color='currentColor'
            />
        );
    }

    return (
        <div
            className={classNames('VoiceAudioPlayer', {
                'VoiceAudioPlayer--playing': isPlaying,
                'VoiceAudioPlayer--error': hasError,
            })}
            data-testid={`voice-audio-player-${fileInfo.id}`}
            onClick={(e) => e.stopPropagation()}
        >
            <audio
                ref={audioRef}
                src={fileUrl}
                preload='metadata'
                onLoadedMetadata={(e) => {
                    const dur = e.currentTarget.duration;
                    if (Number.isFinite(dur) && dur > 0) {
                        setDurationMs(dur * 1000);
                    }
                    e.currentTarget.playbackRate = playbackRate;
                }}
                onDurationChange={(e) => {
                    const dur = e.currentTarget.duration;
                    if (Number.isFinite(dur) && dur > 0) {
                        setDurationMs(dur * 1000);
                    }
                }}
                onTimeUpdate={(e) => {
                    setCurrentTimeMs(e.currentTarget.currentTime * 1000);
                }}
                onWaiting={() => setIsBuffering(true)}
                onPlaying={() => {
                    setIsBuffering(false);
                    setIsPlaying(true);
                }}
                onPause={() => {
                    setIsPlaying(false);
                    setIsBuffering(false);
                }}
                onEnded={() => {
                    setIsPlaying(false);
                    setIsBuffering(false);
                    setCurrentTimeMs(0);
                    if (audioRef.current) {
                        audioRef.current.currentTime = 0;
                    }
                    if (voicePlaybackCoordinator.getActivePlayerId() === playerId) {
                        voicePlaybackCoordinator.setActivePlayer(null);
                    }
                }}
                onError={() => {
                    setIsPlaying(false);
                    setIsBuffering(false);
                    setHasError(true);
                }}
            />

            <button
                type='button'
                className='VoiceAudioPlayer__playBtn'
                onClick={togglePlay}
                data-testid='voice-player-play-button'
                aria-label={isPlaying ? formatMessage({
                    id: 'voice_message.pause',
                    defaultMessage: 'Pause voice message',
                }) : formatMessage({
                    id: 'voice_message.play',
                    defaultMessage: 'Play voice message',
                })}
            >
                {playButtonContent}
            </button>

            <div className='VoiceAudioPlayer__body'>
                <div
                    ref={waveformRef}
                    className='VoiceAudioPlayer__waveform'
                    role='slider'
                    tabIndex={0}
                    aria-label={formatMessage({
                        id: 'voice_message.seek_slider',
                        defaultMessage: 'Voice message timeline',
                    })}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(progress * 100)}
                    data-testid='voice-player-waveform'
                    onPointerDown={handleWaveformPointerDown}
                    onPointerMove={handleWaveformPointerMove}
                    onPointerUp={handleWaveformPointerUp}
                    onPointerCancel={handleWaveformPointerUp}
                    onKeyDown={handleWaveformKeyDown}
                >
                    {bars.map((height, idx) => {
                        const barPos = (idx + 0.5) / Math.max(1, bars.length);
                        const isPlayed = progress > 0 && barPos <= progress;
                        return (
                            <span
                                key={idx}
                                className={classNames('VoiceAudioPlayer__bar', {
                                    'VoiceAudioPlayer__bar--played': isPlayed,
                                })}
                                style={{height: `${Math.max(14, Math.min(100, height))}%`}}
                            />
                        );
                    })}
                </div>

                <div className='VoiceAudioPlayer__meta'>
                    <span
                        className='VoiceAudioPlayer__time'
                        data-testid='voice-player-time'
                    >
                        {hasError ? formatMessage({
                            id: 'voice_message.playback_error',
                            defaultMessage: 'Unable to play audio',
                        }) : displayedDuration}
                    </span>

                    {!isVoiceNamed && !hasError && (
                        <span
                            className='VoiceAudioPlayer__filename'
                            title={fileInfo.name}
                        >
                            {fileInfo.name}
                        </span>
                    )}

                    <div className='VoiceAudioPlayer__controls'>
                        <button
                            type='button'
                            className='VoiceAudioPlayer__speedBtn'
                            onClick={handleCycleSpeed}
                            data-testid='voice-player-speed-button'
                            aria-label={formatMessage({
                                id: 'voice_message.playback_speed',
                                defaultMessage: 'Change playback speed',
                            })}
                        >
                            {`${playbackRate}×`}
                        </button>

                        {canDownloadFiles && (
                            <a
                                className='VoiceAudioPlayer__downloadBtn'
                                href={downloadUrl}
                                download={fileInfo.name}
                                aria-label={formatMessage({
                                    id: 'voice_message.download',
                                    defaultMessage: 'Download audio',
                                })}
                                title={formatMessage({
                                    id: 'voice_message.download',
                                    defaultMessage: 'Download audio',
                                })}
                            >
                                <DownloadOutlineIcon size={16}/>
                            </a>
                        )}

                        {fileActions}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default memo(VoiceAudioPlayer);
