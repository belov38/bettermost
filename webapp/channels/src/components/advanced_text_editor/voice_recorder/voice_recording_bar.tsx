// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {memo, useCallback, useEffect, useId, useRef, useState} from 'react';
import {useIntl} from 'react-intl';

import {
    ChevronLeftIcon,
    MicrophoneIcon,
    PauseIcon,
    PlayIcon,
    SendIcon,
    TrashCanOutlineIcon,
} from '@mattermost/compass-icons/components';

import {formatVoiceDuration, voicePlaybackCoordinator} from 'utils/voice_message';

import type {VoiceRecorderPhase} from './use_voice_recorder';
import type {VoiceGestureDrag} from './voice_record_button';

type Props = {
    phase: VoiceRecorderPhase;
    elapsedMs: number;
    liveLevels: number[];
    previewUrl: string | null;
    previewWaveform: number[];
    drag: VoiceGestureDrag;
    onPause: () => void;
    onResume: () => void;
    onCancel: () => void;
    onSend: () => void;
};

const VoiceRecordingBar = ({
    phase,
    elapsedMs,
    liveLevels,
    previewUrl,
    previewWaveform,
    drag,
    onPause,
    onResume,
    onCancel,
    onSend,
}: Props) => {
    const {formatMessage} = useIntl();
    const previewPlayerId = useId();
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
    const [previewProgress, setPreviewProgress] = useState(0);
    const [previewCurrentMs, setPreviewCurrentMs] = useState(0);

    useEffect(() => {
        const unsub = voicePlaybackCoordinator.subscribeActivePlayer((activeId) => {
            if (activeId !== previewPlayerId && audioRef.current && !audioRef.current.paused) {
                audioRef.current.pause();
                setIsPreviewPlaying(false);
            }
        });
        return () => {
            unsub();
            if (voicePlaybackCoordinator.getActivePlayerId() === previewPlayerId) {
                voicePlaybackCoordinator.setActivePlayer(null);
            }
        };
    }, [previewPlayerId]);

    useEffect(() => {
        if (phase !== 'paused') {
            setIsPreviewPlaying(false);
            setPreviewProgress(0);
            setPreviewCurrentMs(0);
            if (audioRef.current) {
                audioRef.current.pause();
                audioRef.current.currentTime = 0;
            }
            if (voicePlaybackCoordinator.getActivePlayerId() === previewPlayerId) {
                voicePlaybackCoordinator.setActivePlayer(null);
            }
        }
    }, [phase, previewPlayerId]);

    const togglePreviewPlay = useCallback(() => {
        const audio = audioRef.current;
        if (!audio || !previewUrl) {
            return;
        }
        if (isPreviewPlaying) {
            audio.pause();
            setIsPreviewPlaying(false);
            if (voicePlaybackCoordinator.getActivePlayerId() === previewPlayerId) {
                voicePlaybackCoordinator.setActivePlayer(null);
            }
        } else {
            voicePlaybackCoordinator.setActivePlayer(previewPlayerId);
            audio.play().then(() => {
                setIsPreviewPlaying(true);
            }).catch(() => {
                setIsPreviewPlaying(false);
                if (voicePlaybackCoordinator.getActivePlayerId() === previewPlayerId) {
                    voicePlaybackCoordinator.setActivePlayer(null);
                }
            });
        }
    }, [isPreviewPlaying, previewPlayerId, previewUrl]);

    const handlePreviewSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        const audio = audioRef.current;
        if (!audio || !previewUrl) {
            return;
        }
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) {
            return;
        }
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const durationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : elapsedMs / 1000;
        if (durationSec > 0) {
            audio.currentTime = ratio * durationSec;
            setPreviewProgress(ratio);
            setPreviewCurrentMs(ratio * durationSec * 1000);
        }
    }, [elapsedMs, previewUrl]);

    const handlePreviewKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
        const audio = audioRef.current;
        if (!audio || !previewUrl) {
            return;
        }
        const durationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : elapsedMs / 1000;
        if (durationSec <= 0) {
            return;
        }
        if (e.key === 'ArrowRight') {
            e.preventDefault();
            const nextSec = Math.min(durationSec, audio.currentTime + 5);
            audio.currentTime = nextSec;
            setPreviewProgress(nextSec / durationSec);
            setPreviewCurrentMs(nextSec * 1000);
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            const nextSec = Math.max(0, audio.currentTime - 5);
            audio.currentTime = nextSec;
            setPreviewProgress(nextSec / durationSec);
            setPreviewCurrentMs(nextSec * 1000);
        }
    }, [elapsedMs, previewUrl]);

    if (phase === 'idle') {
        return null;
    }

    const isHolding = phase === 'holding';
    const isPaused = phase === 'paused';
    const isSending = phase === 'sending';
    const barsToRender = isPaused && previewWaveform.length > 0 ? previewWaveform : liveLevels;
    const displayTime = isPaused && isPreviewPlaying ? formatVoiceDuration(previewCurrentMs) : formatVoiceDuration(elapsedMs);

    return (
        <div
            className={classNames('VoiceRecordingBar', `VoiceRecordingBar--${phase}`)}
            data-testid='voice-recording-bar'
            role='region'
            aria-label={formatMessage({
                id: 'voice_message.recording_bar_aria',
                defaultMessage: 'Voice message recording controls',
            })}
        >
            {isPaused && previewUrl && (
                <audio
                    ref={audioRef}
                    src={previewUrl}
                    preload='metadata'
                    onTimeUpdate={(e) => {
                        const audio = e.currentTarget;
                        const durationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : elapsedMs / 1000;
                        if (durationSec > 0) {
                            setPreviewProgress(Math.min(1, audio.currentTime / durationSec));
                            setPreviewCurrentMs(audio.currentTime * 1000);
                        }
                    }}
                    onEnded={() => {
                        setIsPreviewPlaying(false);
                        setPreviewProgress(0);
                        setPreviewCurrentMs(0);
                        if (voicePlaybackCoordinator.getActivePlayerId() === previewPlayerId) {
                            voicePlaybackCoordinator.setActivePlayer(null);
                        }
                    }}
                />
            )}

            <div className='VoiceRecordingBar__left'>
                {!isHolding && (
                    <button
                        type='button'
                        className='VoiceRecordingBar__iconBtn VoiceRecordingBar__iconBtn--danger'
                        onClick={onCancel}
                        disabled={isSending}
                        data-testid='voice-cancel-button'
                        aria-label={formatMessage({
                            id: 'voice_message.delete_recording',
                            defaultMessage: 'Delete voice recording',
                        })}
                        title={formatMessage({
                            id: 'voice_message.delete_recording',
                            defaultMessage: 'Delete voice recording',
                        })}
                    >
                        <TrashCanOutlineIcon size={18}/>
                    </button>
                )}

                {isPaused && previewUrl ? (
                    <button
                        type='button'
                        className='VoiceRecordingBar__iconBtn VoiceRecordingBar__iconBtn--preview'
                        onClick={togglePreviewPlay}
                        data-testid='voice-preview-play-button'
                        aria-label={isPreviewPlaying ? formatMessage({
                            id: 'voice_message.pause_preview',
                            defaultMessage: 'Pause preview',
                        }) : formatMessage({
                            id: 'voice_message.play_preview',
                            defaultMessage: 'Play preview',
                        })}
                    >
                        {isPreviewPlaying ? <PauseIcon size={16}/> : <PlayIcon size={16}/>}
                    </button>
                ) : (
                    <span
                        className={classNames('VoiceRecordingBar__dot', {
                            'VoiceRecordingBar__dot--paused': isPaused || isSending,
                        })}
                        aria-hidden='true'
                    />
                )}

                <span
                    className='VoiceRecordingBar__timer'
                    data-testid='voice-recording-timer'
                >
                    {displayTime}
                </span>
            </div>

            <div className='VoiceRecordingBar__center'>
                {isHolding ? (
                    <>
                        <div
                            className='VoiceRecordingBar__waveform VoiceRecordingBar__waveform--live'
                            aria-hidden='true'
                        >
                            {barsToRender.map((level, idx) => (
                                <span
                                    key={idx}
                                    className='VoiceRecordingBar__bar'
                                    style={{height: `${Math.max(12, Math.min(100, level))}%`}}
                                />
                            ))}
                        </div>
                        <div
                            className={classNames('VoiceRecordingBar__slideHint', {
                                cancelling: drag.cancelProgress > 0.45,
                            })}
                            style={{
                                transform: `translateX(${Math.round(drag.dx * 0.55)}px)`,
                                opacity: Math.max(0.2, 1 - (drag.cancelProgress * 0.5)),
                            }}
                            data-testid='voice-slide-cancel-hint'
                        >
                            <ChevronLeftIcon size={16}/>
                            <span>
                                {formatMessage({
                                    id: 'voice_message.slide_to_cancel',
                                    defaultMessage: 'Slide to cancel',
                                })}
                            </span>
                        </div>
                    </>
                ) : (
                    <div
                        className={classNames('VoiceRecordingBar__waveform', {
                            'VoiceRecordingBar__waveform--interactive': isPaused && Boolean(previewUrl),
                        })}
                        onClick={isPaused && previewUrl ? handlePreviewSeek : undefined}
                        onKeyDown={isPaused && previewUrl ? handlePreviewKeyDown : undefined}
                        tabIndex={isPaused && previewUrl ? 0 : undefined}
                        role={isPaused && previewUrl ? 'slider' : undefined}
                        aria-valuemin={isPaused && previewUrl ? 0 : undefined}
                        aria-valuemax={isPaused && previewUrl ? 100 : undefined}
                        aria-valuenow={isPaused && previewUrl ? Math.round(previewProgress * 100) : undefined}
                        aria-label={isPaused && previewUrl ? formatMessage({
                            id: 'voice_message.seek_preview',
                            defaultMessage: 'Seek voice preview',
                        }) : undefined}
                    >
                        {barsToRender.map((level, idx) => {
                            const ratio = (idx + 0.5) / Math.max(1, barsToRender.length);
                            const isPlayed = isPaused && previewProgress > 0 && ratio <= previewProgress;
                            return (
                                <span
                                    key={idx}
                                    className={classNames('VoiceRecordingBar__bar', {
                                        'VoiceRecordingBar__bar--played': isPlayed,
                                    })}
                                    style={{height: `${Math.max(12, Math.min(100, level))}%`}}
                                />
                            );
                        })}
                    </div>
                )}
            </div>

            {!isHolding && (
                <div className='VoiceRecordingBar__right'>
                    {isPaused ? (
                        <button
                            type='button'
                            className='VoiceRecordingBar__iconBtn VoiceRecordingBar__iconBtn--resume'
                            onClick={onResume}
                            disabled={isSending}
                            data-testid='voice-resume-button'
                            aria-label={formatMessage({
                                id: 'voice_message.resume_recording',
                                defaultMessage: 'Resume recording',
                            })}
                            title={formatMessage({
                                id: 'voice_message.resume_recording',
                                defaultMessage: 'Resume recording',
                            })}
                        >
                            <MicrophoneIcon size={18}/>
                        </button>
                    ) : (
                        <button
                            type='button'
                            className='VoiceRecordingBar__iconBtn VoiceRecordingBar__iconBtn--pause'
                            onClick={onPause}
                            disabled={isSending}
                            data-testid='voice-pause-button'
                            aria-label={formatMessage({
                                id: 'voice_message.pause_recording',
                                defaultMessage: 'Pause recording',
                            })}
                            title={formatMessage({
                                id: 'voice_message.pause_recording',
                                defaultMessage: 'Pause recording',
                            })}
                        >
                            <PauseIcon size={18}/>
                        </button>
                    )}

                    <button
                        type='button'
                        className={classNames('VoiceRecordingBar__sendBtn', {sending: isSending})}
                        onClick={onSend}
                        disabled={isSending}
                        data-testid='voice-send-button'
                        aria-label={formatMessage({
                            id: 'voice_message.send_recording',
                            defaultMessage: 'Send voice message',
                        })}
                        title={formatMessage({
                            id: 'voice_message.send_recording',
                            defaultMessage: 'Send voice message',
                        })}
                    >
                        {isSending ? (
                            <span className='VoiceRecordingBar__spinner'/>
                        ) : (
                            <SendIcon
                                size={18}
                                color='currentColor'
                            />
                        )}
                    </button>
                </div>
            )}
        </div>
    );
};

export default memo(VoiceRecordingBar);
