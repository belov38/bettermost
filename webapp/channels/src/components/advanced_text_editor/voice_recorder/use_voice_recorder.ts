// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {useIntl} from 'react-intl';

import {
    VOICE_MESSAGE_MAX_DURATION_MS,
    VOICE_MESSAGE_MIN_DURATION_MS,
    VOICE_MESSAGE_WAVEFORM_BARS,
    buildVoiceMessageFileName,
    normalizeWaveform,
    selectVoiceRecorderFormat,
    voiceRecorderCoordinator,
    type VoiceMessageMeta,
} from 'utils/voice_message';

export type VoiceRecorderPhase = 'idle' | 'holding' | 'locked' | 'paused' | 'sending';

export type VoiceRecordingResult = {
    file: File;
    meta: Required<VoiceMessageMeta>;
};

export type UseVoiceRecorderParams = {
    channelId: string;
    rootId: string;
    isInActiveCall: boolean;
    maxFileSize: number;
    onSend: (result: VoiceRecordingResult) => Promise<void>;
};

const LEVEL_SAMPLE_INTERVAL_MS = 65;
const LIVE_WAVEFORM_BARS = 32;

function getAudioContextCtor(): typeof AudioContext | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    return window.AudioContext || (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
}

export function useVoiceRecorder({
    channelId,
    rootId,
    isInActiveCall,
    maxFileSize,
    onSend,
}: UseVoiceRecorderParams) {
    const {formatMessage} = useIntl();
    const instanceId = useId();

    const [phase, setPhase] = useState<VoiceRecorderPhase>('idle');
    const [elapsedMs, setElapsedMs] = useState(0);
    const [liveLevels, setLiveLevels] = useState<number[]>(() => new Array(LIVE_WAVEFORM_BARS).fill(12));
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [previewWaveform, setPreviewWaveform] = useState<number[]>([]);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [hintMessage, setHintMessage] = useState<string | null>(null);
    const [otherRecorderActive, setOtherRecorderActive] = useState(false);

    const phaseRef = useRef<VoiceRecorderPhase>('idle');
    const mountedRef = useRef(true);
    const sessionGenRef = useRef(0);

    // Media / Web Audio refs
    const streamRef = useRef<MediaStream | null>(null);
    const recorderRef = useRef<MediaRecorder | null>(null);
    const audioContextRef = useRef<AudioContext | null>(null);
    const analyserRef = useRef<AnalyserNode | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const formatRef = useRef<{mimeType: string; extension: string} | null>(null);

    // Timing & waveform sample tracking
    const accumulatedMsRef = useRef(0);
    const segmentStartRef = useRef<number | null>(null);
    const allSamplesRef = useRef<number[]>([]);
    const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const hintTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const errorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const previewUrlRef = useRef<string | null>(null);

    // If user released/locked/cancelled while getUserMedia was still awaiting permission
    const pendingReleaseActionRef = useRef<'none' | 'cancel' | 'send' | 'lock'>('none');
    const startingRef = useRef(false);
    const isInActiveCallRef = useRef(isInActiveCall);
    isInActiveCallRef.current = isInActiveCall;
    const onSendRef = useRef(onSend);
    onSendRef.current = onSend;

    const updatePhase = useCallback((next: VoiceRecorderPhase) => {
        phaseRef.current = next;
        if (mountedRef.current) {
            setPhase(next);
        }
    }, []);

    const showHint = useCallback((msg: string) => {
        if (hintTimeoutRef.current) {
            clearTimeout(hintTimeoutRef.current);
        }
        if (mountedRef.current) {
            setHintMessage(msg);
        }
        hintTimeoutRef.current = setTimeout(() => {
            if (mountedRef.current) {
                setHintMessage(null);
            }
        }, 2600);
    }, []);

    const showError = useCallback((msg: string) => {
        if (errorTimeoutRef.current) {
            clearTimeout(errorTimeoutRef.current);
        }
        if (mountedRef.current) {
            setErrorMessage(msg);
        }
        errorTimeoutRef.current = setTimeout(() => {
            if (mountedRef.current) {
                setErrorMessage(null);
            }
        }, 5000);
    }, []);

    const revokePreview = useCallback(() => {
        if (previewUrlRef.current) {
            URL.revokeObjectURL(previewUrlRef.current);
            previewUrlRef.current = null;
        }
        if (mountedRef.current) {
            setPreviewUrl(null);
        }
    }, []);

    const stopTimers = useCallback(() => {
        if (timerIntervalRef.current) {
            clearInterval(timerIntervalRef.current);
            timerIntervalRef.current = null;
        }
    }, []);

    const getCurrentElapsedMs = useCallback(() => {
        if (segmentStartRef.current !== null) {
            return accumulatedMsRef.current + (Date.now() - segmentStartRef.current);
        }
        return accumulatedMsRef.current;
    }, []);

    const releaseMediaResources = useCallback(() => {
        stopTimers();
        if (recorderRef.current) {
            try {
                recorderRef.current.ondataavailable = null;
                recorderRef.current.onstop = null;
                recorderRef.current.onerror = null;
                if (recorderRef.current.state !== 'inactive') {
                    recorderRef.current.stop();
                }
            } catch {
                // Ignore if already stopped
            }
            recorderRef.current = null;
        }
        if (streamRef.current) {
            streamRef.current.getTracks().forEach((track) => {
                try {
                    track.stop();
                } catch {
                    // Ignore
                }
            });
            streamRef.current = null;
        }
        if (audioContextRef.current) {
            audioContextRef.current.close().catch(() => {});
            audioContextRef.current = null;
            analyserRef.current = null;
        }
        voiceRecorderCoordinator.release(instanceId);
    }, [instanceId, stopTimers]);

    const resetAllState = useCallback(() => {
        releaseMediaResources();
        revokePreview();
        chunksRef.current = [];
        allSamplesRef.current = [];
        accumulatedMsRef.current = 0;
        segmentStartRef.current = null;
        formatRef.current = null;
        pendingReleaseActionRef.current = 'none';
        startingRef.current = false;
        if (mountedRef.current) {
            setElapsedMs(0);
            setLiveLevels(new Array(LIVE_WAVEFORM_BARS).fill(12));
            setPreviewWaveform([]);
        }
        updatePhase('idle');
    }, [releaseMediaResources, revokePreview, updatePhase]);

    const sampleAmplitude = useCallback(() => {
        const analyser = analyserRef.current;
        if (!analyser) {
            return 0.12;
        }
        const bufferLength = analyser.fftSize;
        const dataArray = new Uint8Array(bufferLength);
        analyser.getByteTimeDomainData(dataArray);
        let sumSq = 0;
        for (let i = 0; i < bufferLength; i++) {
            const norm = (dataArray[i] - 128) / 128;
            sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / bufferLength);

        // Apply perceptual curve so normal speech produces expressive bars
        return Math.min(1, Math.pow(rms * 3.4, 0.72));
    }, []);

    const buildPreviewFromChunks = useCallback(() => {
        revokePreview();
        const mimeType = formatRef.current?.mimeType || 'audio/mp4';
        if (chunksRef.current.length > 0) {
            const blob = new Blob(chunksRef.current, {type: mimeType});
            if (blob.size > 0) {
                const url = URL.createObjectURL(blob);
                previewUrlRef.current = url;
                if (mountedRef.current) {
                    setPreviewUrl(url);
                }
            }
        }
        if (mountedRef.current) {
            setPreviewWaveform(normalizeWaveform(allSamplesRef.current, VOICE_MESSAGE_WAVEFORM_BARS));
        }
    }, [revokePreview]);

    const pauseRecording = useCallback(() => {
        const recorder = recorderRef.current;
        if (!recorder || (phaseRef.current !== 'locked' && phaseRef.current !== 'holding')) {
            return;
        }

        stopTimers();
        if (segmentStartRef.current !== null) {
            accumulatedMsRef.current += Date.now() - segmentStartRef.current;
            segmentStartRef.current = null;
            if (mountedRef.current) {
                setElapsedMs(accumulatedMsRef.current);
            }
        }

        if (recorder.state === 'recording') {
            try {
                if (typeof recorder.requestData === 'function') {
                    recorder.requestData();
                }
                if (typeof recorder.pause === 'function') {
                    recorder.pause();
                }
            } catch {
                // Some browsers disallow requestData/pause right at start; proceed
            }
        }

        updatePhase('paused');

        // Allow ondataavailable to flush latest chunk before generating preview URL
        setTimeout(() => {
            if (phaseRef.current === 'paused') {
                buildPreviewFromChunks();
            }
        }, 80);
    }, [buildPreviewFromChunks, stopTimers, updatePhase]);

    const startSamplingLoop = useCallback(() => {
        stopTimers();
        timerIntervalRef.current = setInterval(() => {
            if (phaseRef.current !== 'holding' && phaseRef.current !== 'locked') {
                return;
            }
            const nowElapsed = getCurrentElapsedMs();
            if (mountedRef.current) {
                setElapsedMs(nowElapsed);
            }

            const level = sampleAmplitude();
            allSamplesRef.current.push(level);
            const barHeight = Math.max(10, Math.min(100, Math.round(10 + (level * 90))));
            if (mountedRef.current) {
                setLiveLevels((prev) => [...prev.slice(1), barHeight]);
            }

            if (nowElapsed >= VOICE_MESSAGE_MAX_DURATION_MS) {
                pauseRecording();
                showHint(formatMessage({
                    id: 'voice_message.max_duration_reached',
                    defaultMessage: 'Maximum recording length (5:00) reached. Press Send to post.',
                }));
            }
        }, LEVEL_SAMPLE_INTERVAL_MS);
    }, [formatMessage, getCurrentElapsedMs, pauseRecording, sampleAmplitude, showHint, stopTimers]);

    const resumeRecording = useCallback(() => {
        const recorder = recorderRef.current;
        if (!recorder || phaseRef.current !== 'paused') {
            return;
        }
        if (accumulatedMsRef.current >= VOICE_MESSAGE_MAX_DURATION_MS) {
            return;
        }
        if (isInActiveCall) {
            showHint(formatMessage({
                id: 'voice_message.unavailable_in_call',
                defaultMessage: 'Voice messages cannot be recorded during an active call.',
            }));
            return;
        }

        revokePreview();
        try {
            if (recorder.state === 'paused' && typeof recorder.resume === 'function') {
                recorder.resume();
            }
        } catch {
            // Ignore resume error
        }

        segmentStartRef.current = Date.now();
        updatePhase('locked');
        startSamplingLoop();
    }, [formatMessage, isInActiveCall, revokePreview, showHint, startSamplingLoop, updatePhase]);

    const stopRecorderAndCollectBlob = useCallback((): Promise<Blob> => {
        const recorder = recorderRef.current;
        const localChunks = chunksRef.current;
        const mimeType = formatRef.current?.mimeType || 'audio/mp4';

        return new Promise((resolve) => {
            if (!recorder || recorder.state === 'inactive') {
                resolve(new Blob(localChunks, {type: mimeType}));
                return;
            }

            let settled = false;
            const finish = () => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(new Blob(localChunks, {type: mimeType}));
            };

            const safetyTimeout = setTimeout(finish, 1500);
            recorder.onstop = () => {
                clearTimeout(safetyTimeout);
                finish();
            };

            try {
                recorder.stop();
            } catch {
                clearTimeout(safetyTimeout);
                finish();
            }
        });
    }, []);

    const finishAndSend = useCallback(async () => {
        if (phaseRef.current === 'idle' || phaseRef.current === 'sending') {
            return;
        }

        if (startingRef.current) {
            pendingReleaseActionRef.current = 'send';
            return;
        }

        stopTimers();
        const finalDurationMs = getCurrentElapsedMs();
        segmentStartRef.current = null;
        accumulatedMsRef.current = finalDurationMs;

        if (finalDurationMs < VOICE_MESSAGE_MIN_DURATION_MS) {
            resetAllState();
            showHint(formatMessage({
                id: 'voice_message.hold_to_record_hint',
                defaultMessage: 'Hold to record, slide up to lock',
            }));
            return;
        }

        // Bind session generation, destination callback, format, and waveform before awaiting MediaRecorder stop
        const sendGen = sessionGenRef.current;
        const send = onSendRef.current;
        const format = formatRef.current || {mimeType: 'audio/mp4', extension: 'm4a'};
        const waveform = normalizeWaveform(allSamplesRef.current, VOICE_MESSAGE_WAVEFORM_BARS);

        updatePhase('sending');
        revokePreview();

        const blob = await stopRecorderAndCollectBlob();
        if (!mountedRef.current || sendGen !== sessionGenRef.current) {
            return;
        }

        // Stop mic tracks as soon as blob is captured
        releaseMediaResources();

        if (!blob || blob.size === 0) {
            resetAllState();
            showError(formatMessage({
                id: 'voice_message.empty_recording',
                defaultMessage: 'Could not capture audio. Please check your microphone and try again.',
            }));
            return;
        }

        if (maxFileSize > 0 && blob.size > maxFileSize) {
            resetAllState();
            showError(formatMessage({
                id: 'voice_message.file_too_large',
                defaultMessage: 'Voice message exceeds the server file size limit.',
            }));
            return;
        }

        const baseMimeType = format.mimeType.split(';')[0] || 'audio/mp4';
        const fileName = buildVoiceMessageFileName(format.extension);
        const file = new File([blob], fileName, {type: baseMimeType});

        try {
            await send({
                file,
                meta: {
                    duration_ms: Math.round(finalDurationMs),
                    waveform,
                },
            });
            if (!mountedRef.current || sendGen !== sessionGenRef.current) {
                return;
            }
            resetAllState();
        } catch {
            if (!mountedRef.current || sendGen !== sessionGenRef.current) {
                return;
            }

            // Preserve the captured recording in paused state so user can preview or retry sending
            const url = URL.createObjectURL(blob);
            previewUrlRef.current = url;
            chunksRef.current = [blob];
            setPreviewUrl(url);
            setPreviewWaveform(waveform);
            updatePhase('paused');
            showError(formatMessage({
                id: 'voice_message.send_failed',
                defaultMessage: 'Failed to send voice message. Please try again.',
            }));
        }
    }, [
        formatMessage,
        getCurrentElapsedMs,
        maxFileSize,
        releaseMediaResources,
        resetAllState,
        revokePreview,
        showError,
        showHint,
        stopRecorderAndCollectBlob,
        stopTimers,
        updatePhase,
    ]);

    const cancelRecording = useCallback(() => {
        if (startingRef.current) {
            pendingReleaseActionRef.current = 'cancel';
            sessionGenRef.current += 1;
        }
        resetAllState();
    }, [resetAllState]);

    const lockRecording = useCallback(() => {
        if (startingRef.current) {
            pendingReleaseActionRef.current = 'lock';
            return;
        }
        if (phaseRef.current === 'holding') {
            updatePhase('locked');
        }
    }, [updatePhase]);

    const startRecording = useCallback(async (initialMode: 'holding' | 'locked' = 'holding') => {
        if (phaseRef.current !== 'idle' || startingRef.current) {
            return;
        }

        if (isInActiveCall) {
            showHint(formatMessage({
                id: 'voice_message.unavailable_in_call',
                defaultMessage: 'Voice messages cannot be recorded during an active call.',
            }));
            return;
        }

        const format = selectVoiceRecorderFormat();
        if (!format || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
            showError(formatMessage({
                id: 'voice_message.unsupported_browser',
                defaultMessage: 'Voice recording is not supported in this browser.',
            }));
            return;
        }

        if (!voiceRecorderCoordinator.claim(instanceId)) {
            showHint(formatMessage({
                id: 'voice_message.already_recording',
                defaultMessage: 'Finish the other voice recording first.',
            }));
            return;
        }

        setErrorMessage(null);
        setHintMessage(null);
        startingRef.current = true;
        pendingReleaseActionRef.current = 'none';
        const gen = ++sessionGenRef.current;

        updatePhase(initialMode);

        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });

            // Check if cancelled or superseded while awaiting mic permission
            const pendingAction = pendingReleaseActionRef.current as 'none' | 'cancel' | 'send' | 'lock';
            if (gen !== sessionGenRef.current || pendingAction === 'cancel') {
                // A newer session or an explicit cancel already owns the shared state; stop only this stream.
                stream.getTracks().forEach((t) => t.stop());
                return;
            }

            if (!mountedRef.current || isInActiveCallRef.current) {
                stream.getTracks().forEach((t) => t.stop());
                voiceRecorderCoordinator.release(instanceId);
                startingRef.current = false;
                if (mountedRef.current) {
                    resetAllState();
                }
                return;
            }

            // If user already released while permission prompt was showing (short tap), abort cleanly
            if (pendingAction === 'send') {
                stream.getTracks().forEach((t) => t.stop());
                voiceRecorderCoordinator.release(instanceId);
                startingRef.current = false;
                resetAllState();
                showHint(formatMessage({
                    id: 'voice_message.hold_to_record_hint',
                    defaultMessage: 'Hold to record, slide up to lock',
                }));
                return;
            }

            const targetPhase = pendingAction === 'lock' ? 'locked' : initialMode;
            pendingReleaseActionRef.current = 'none';

            streamRef.current = stream;
            formatRef.current = format;
            chunksRef.current = [];
            allSamplesRef.current = [];
            accumulatedMsRef.current = 0;

            // Setup live waveform analyser
            const AudioCtx = getAudioContextCtor();
            if (AudioCtx) {
                try {
                    const ctx = new AudioCtx();
                    const source = ctx.createMediaStreamSource(stream);
                    const analyser = ctx.createAnalyser();
                    analyser.fftSize = 256;
                    analyser.smoothingTimeConstant = 0.65;
                    source.connect(analyser);
                    audioContextRef.current = ctx;
                    analyserRef.current = analyser;
                } catch {
                    // Waveform falls back cleanly if AudioContext is unavailable
                }
            }

            const recorderOptions: MediaRecorderOptions = {audioBitsPerSecond: 64000};
            if (format.mimeType) {
                recorderOptions.mimeType = format.mimeType;
            }

            const recorder = new MediaRecorder(stream, recorderOptions);
            recorder.ondataavailable = (event: BlobEvent) => {
                if (event.data && event.data.size > 0) {
                    chunksRef.current.push(event.data);
                }
            };
            recorder.onerror = () => {
                if (mountedRef.current) {
                    resetAllState();
                    showError(formatMessage({
                        id: 'voice_message.recording_error',
                        defaultMessage: 'An error occurred while recording. Please try again.',
                    }));
                }
            };

            recorderRef.current = recorder;
            recorder.start(250);

            segmentStartRef.current = Date.now();
            startingRef.current = false;
            if (mountedRef.current) {
                setElapsedMs(0);
                setLiveLevels(new Array(LIVE_WAVEFORM_BARS).fill(12));
            }
            updatePhase(targetPhase);
            startSamplingLoop();
        } catch (err) {
            if (gen !== sessionGenRef.current) {
                return;
            }
            startingRef.current = false;
            resetAllState();
            const domErr = err as {name?: string};
            if (domErr?.name === 'NotAllowedError' || domErr?.name === 'PermissionDeniedError') {
                showError(formatMessage({
                    id: 'voice_message.permission_denied',
                    defaultMessage: 'Microphone permission denied. Allow microphone access in your browser settings.',
                }));
            } else if (domErr?.name === 'NotFoundError' || domErr?.name === 'DevicesNotFoundError') {
                showError(formatMessage({
                    id: 'voice_message.no_microphone',
                    defaultMessage: 'No microphone was found on this device.',
                }));
            } else {
                showError(formatMessage({
                    id: 'voice_message.start_recording_error',
                    defaultMessage: 'Unable to start microphone recording. Please try again.',
                }));
            }
        }
    }, [formatMessage, instanceId, isInActiveCall, resetAllState, showError, showHint, startSamplingLoop, updatePhase]);

    // Subscribe to other composers recording
    useEffect(() => {
        return voiceRecorderCoordinator.subscribe((activeId) => {
            setOtherRecorderActive(Boolean(activeId && activeId !== instanceId));
        });
    }, [instanceId]);

    // Cancel recording and invalidate pending mic acquisition if channel/thread changes
    useEffect(() => {
        return () => {
            if (phaseRef.current !== 'idle' || startingRef.current) {
                sessionGenRef.current += 1;
                resetAllState();
            }
        };
    }, [channelId, rootId, resetAllState]);

    // Pause recording (or cancel pending mic acquisition) if user joins a Calls call
    useEffect(() => {
        if (!isInActiveCall) {
            return;
        }
        if (startingRef.current) {
            sessionGenRef.current += 1;
            resetAllState();
        } else if (phaseRef.current === 'holding' || phaseRef.current === 'locked') {
            pauseRecording();
        }
    }, [isInActiveCall, pauseRecording, resetAllState]);

    // Cleanup on unmount
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (hintTimeoutRef.current) {
                clearTimeout(hintTimeoutRef.current);
            }
            if (errorTimeoutRef.current) {
                clearTimeout(errorTimeoutRef.current);
            }
            releaseMediaResources();
            revokePreview();
        };
    }, [releaseMediaResources, revokePreview]);

    return {
        phase,
        isActive: phase !== 'idle',
        elapsedMs,
        liveLevels,
        previewUrl,
        previewWaveform,
        errorMessage,
        hintMessage,
        otherRecorderActive,
        startHold: () => startRecording('holding'),
        startLocked: () => startRecording('locked'),
        lockRecording,
        pauseRecording,
        resumeRecording,
        cancelRecording,
        finishAndSend,
        clearMessages: useCallback(() => {
            setErrorMessage(null);
            setHintMessage(null);
        }, []),
    };
}
