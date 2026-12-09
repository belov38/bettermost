// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    AudioModule,
    AudioQuality,
    IOSOutputFormat,
    setAudioModeAsync,
    setIsAudioActiveAsync,
    type AudioMode,
    type AudioRecorder,
    type RecordingOptions,
} from 'expo-audio';
import {File} from 'expo-file-system';
import {useCallback, useEffect, useRef, useState} from 'react';
import {useIntl} from 'react-intl';
import {AppState, DeviceEventEmitter, Platform} from 'react-native';

import {uploadFile} from '@actions/remote/file';
import {createPost} from '@actions/remote/post';
import {getCurrentCall, getGlobalCallsState, observeCurrentCall} from '@calls/state';
import {Events, Screens} from '@constants';
import {useServerUrl} from '@context/server';
import VoiceAudioStore from '@store/voice_audio_store';
import {getFullErrorMessage} from '@utils/errors';
import {pathWithPrefix} from '@utils/file';
import {
    VOICE_NOTE_BIT_RATE,
    VOICE_NOTE_CHANNELS,
    VOICE_NOTE_EXTENSION,
    VOICE_NOTE_MAX_DURATION_MS,
    VOICE_NOTE_MIME_TYPE,
    VOICE_NOTE_MIN_DURATION_MS,
    VOICE_NOTE_WAVEFORM_BARS,
    buildVoiceNoteFileName,
    deleteVoiceNoteFile,
    meteringToNormalizedLevel,
    normalizeWaveform,
    type VoiceMessageMeta,
} from '@utils/file/voice_note';
import {generateId, hapticFeedback} from '@utils/general';
import {logDebug, logError} from '@utils/log';
import {requestMicrophonePermission} from '@utils/permission/microphone';

export type VoiceRecorderPhase = 'idle' | 'holding' | 'locked' | 'paused' | 'sending';

type RecorderStatusSubscription = {remove: () => void};
type FailedVoiceRecording = {uri: string; durationMs: number; waveform: number[]};

const POLL_INTERVAL_MS = 80;
const LIVE_WAVEFORM_BARS = 28;

// Note: Intentionally omit sampleRate on iOS so AVAudioRecorder uses the hardware native rate
// (hardcoding 44100 Hz can crash on 192 kHz iOS hardware in Release builds).
const RECORDING_OPTIONS: RecordingOptions = {
    extension: `.${VOICE_NOTE_EXTENSION}`,
    sampleRate: 44100,
    numberOfChannels: VOICE_NOTE_CHANNELS,
    bitRate: VOICE_NOTE_BIT_RATE,
    isMeteringEnabled: true,
    android: {
        outputFormat: 'mpeg4',
        audioEncoder: 'aac',
    },
    ios: {
        outputFormat: IOSOutputFormat.MPEG4AAC,
        audioQuality: AudioQuality.HIGH,
    },
    web: {
        mimeType: VOICE_NOTE_MIME_TYPE,
        bitsPerSecond: VOICE_NOTE_BIT_RATE,
    },
};

const RECORDING_AUDIO_MODE: AudioMode = {
    allowsRecording: true,
    playsInSilentMode: true,
    interruptionMode: 'mixWithOthers',
    shouldPlayInBackground: false,
    shouldRouteThroughEarpiece: false,
    allowsBackgroundRecording: false,
};

const IDLE_AUDIO_MODE: AudioMode = {
    ...RECORDING_AUDIO_MODE,
    allowsRecording: false,
};

const createFreshRecorder = (): AudioRecorder => {
    const {android, ios, web, sampleRate, ...common} = RECORDING_OPTIONS;
    if (Platform.OS === 'ios') {
        return new AudioModule.AudioRecorder({
            ...common,
            ...ios,
        } as unknown as RecordingOptions);
    }
    return new AudioModule.AudioRecorder({
        ...common,
        sampleRate,
        ...(Platform.OS === 'android' ? android : web),
    } as unknown as RecordingOptions);
};

export type UseVoiceRecorderParams = {
    channelId: string;
    rootId: string;
    currentUserId: string;
    maxFileSize: number;
    onPostCreated?: (postId: string) => void;
};

export function useVoiceRecorder({
    channelId,
    rootId,
    currentUserId,
    maxFileSize,
    onPostCreated,
}: UseVoiceRecorderParams) {
    const intl = useIntl();
    const serverUrl = useServerUrl();

    const [phase, setPhase] = useState<VoiceRecorderPhase>('idle');
    const [elapsedMs, setElapsedMs] = useState(0);
    const [liveLevels, setLiveLevels] = useState<number[]>(() => new Array(LIVE_WAVEFORM_BARS).fill(14));
    const [notice, setNotice] = useState<{text: string; isError: boolean} | null>(null);
    const [canResume, setCanResume] = useState(true);

    const phaseRef = useRef<VoiceRecorderPhase>('idle');
    const mountedRef = useRef(true);
    const recorderRef = useRef<AudioRecorder | null>(null);
    const statusSubRef = useRef<RecorderStatusSubscription | null>(null);
    const failedRecordingRef = useRef<FailedVoiceRecording | null>(null);
    const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const samplesRef = useRef<number[]>([]);
    const elapsedRef = useRef(0);
    const ownsAudioModeRef = useRef(false);
    const startingRef = useRef(false);
    const preparingRef = useRef(false);
    const pendingActionRef = useRef<'none' | 'cancel' | 'send' | 'lock'>('none');
    const genRef = useRef(0);

    const setPhaseSafe = useCallback((next: VoiceRecorderPhase) => {
        phaseRef.current = next;
        if (mountedRef.current) {
            setPhase(next);
        }
    }, []);

    const showNotice = useCallback((text: string, isError = false) => {
        if (noticeTimerRef.current) {
            clearTimeout(noticeTimerRef.current);
        }
        if (mountedRef.current) {
            setNotice({text, isError});
        }
        noticeTimerRef.current = setTimeout(() => {
            if (mountedRef.current) {
                setNotice(null);
            }
        }, isError ? 4000 : 2400);
    }, []);

    const stopPolling = useCallback(() => {
        if (pollTimerRef.current) {
            clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
        }
    }, []);

    const restoreAudioSession = useCallback(async () => {
        if (!ownsAudioModeRef.current) {
            return;
        }
        ownsAudioModeRef.current = false;
        if (getCurrentCall() || getGlobalCallsState().joiningChannelId) {
            return;
        }
        try {
            await setAudioModeAsync(IDLE_AUDIO_MODE);
            await setIsAudioActiveAsync(false);
        } catch (error) {
            logDebug('useVoiceRecorder.restoreAudioSession failed', getFullErrorMessage(error));
        }
    }, []);

    const releaseRecorder = useCallback(async (deleteTempFile: boolean) => {
        stopPolling();
        if (statusSubRef.current) {
            statusSubRef.current.remove();
            statusSubRef.current = null;
        }
        const rec = recorderRef.current;
        recorderRef.current = null;
        let uri: string | null = null;
        if (rec) {
            try {
                uri = rec.uri;
            } catch {
                // Ignore if native recorder was already released
            }
            try {
                await rec.stop();
                uri = rec.uri ?? uri;
            } catch {
                // Recorder may already be stopped
            }
            try {
                rec.release();
            } catch {
                // Ignore double release
            }
        }
        if (deleteTempFile && uri) {
            deleteVoiceNoteFile(uri);
        }
        if (deleteTempFile && failedRecordingRef.current) {
            deleteVoiceNoteFile(failedRecordingRef.current.uri);
            failedRecordingRef.current = null;
        }
        VoiceAudioStore.setRecording(false);
        await restoreAudioSession();
    }, [restoreAudioSession, stopPolling]);

    const resetState = useCallback(async (deleteTempFile: boolean) => {
        pendingActionRef.current = 'none';
        startingRef.current = false;
        preparingRef.current = false;
        await releaseRecorder(deleteTempFile);
        samplesRef.current = [];
        elapsedRef.current = 0;
        if (mountedRef.current) {
            setElapsedMs(0);
            setLiveLevels(new Array(LIVE_WAVEFORM_BARS).fill(14));
            setCanResume(true);
        }
        setPhaseSafe('idle');
    }, [releaseRecorder, setPhaseSafe]);

    const pauseRecording = useCallback(() => {
        const rec = recorderRef.current;
        if (!rec || (phaseRef.current !== 'locked' && phaseRef.current !== 'holding')) {
            return;
        }
        stopPolling();
        try {
            rec.pause();
        } catch (error) {
            logDebug('useVoiceRecorder.pauseRecording failed', getFullErrorMessage(error));
        }

        // Disable allowsRecording while paused so iOS expo-audio does not auto-resume
        // this paused recorder if an external audio interruption ends with shouldResume.
        if (ownsAudioModeRef.current && !getCurrentCall() && !getGlobalCallsState().joiningChannelId) {
            setAudioModeAsync(IDLE_AUDIO_MODE).catch((error) => {
                logDebug('useVoiceRecorder.pauseRecording audio mode reset failed', getFullErrorMessage(error));
            });
        }

        hapticFeedback();
        setPhaseSafe('paused');
    }, [setPhaseSafe, stopPolling]);

    const appendLiveLevel = useCallback((barHeight: number) => {
        setLiveLevels((prev) => [...prev.slice(1), barHeight]);
    }, []);

    const pollRecorderStatus = useCallback(() => {
        const rec = recorderRef.current;
        if (!rec || (phaseRef.current !== 'holding' && phaseRef.current !== 'locked')) {
            return;
        }
        try {
            const status = rec.getStatus();
            const durationMs = status.durationMillis ?? elapsedRef.current;
            elapsedRef.current = durationMs;
            if (mountedRef.current) {
                setElapsedMs(durationMs);
            }

            const level = meteringToNormalizedLevel(status.metering);
            samplesRef.current.push(level);
            const barHeight = Math.max(12, Math.min(100, Math.round(12 + (level * 88))));
            if (mountedRef.current) {
                appendLiveLevel(barHeight);
            }

            if (durationMs >= VOICE_NOTE_MAX_DURATION_MS) {
                pauseRecording();
                showNotice(intl.formatMessage({
                    id: 'mobile.voice_note.max_duration',
                    defaultMessage: 'Maximum recording length (5:00) reached.',
                }), false);
            }
        } catch (error) {
            logDebug('useVoiceRecorder.poll failed', getFullErrorMessage(error));
        }
    }, [appendLiveLevel, intl, pauseRecording, showNotice]);

    const startPolling = useCallback(() => {
        stopPolling();
        pollTimerRef.current = setInterval(pollRecorderStatus, POLL_INTERVAL_MS);
    }, [pollRecorderStatus, stopPolling]);

    const resumeRecording = useCallback(async () => {
        const rec = recorderRef.current;
        if (!rec || phaseRef.current !== 'paused' || failedRecordingRef.current) {
            return;
        }
        if (elapsedRef.current >= VOICE_NOTE_MAX_DURATION_MS) {
            return;
        }
        if (getCurrentCall() || getGlobalCallsState().joiningChannelId) {
            showNotice(intl.formatMessage({
                id: 'mobile.voice_note.unavailable_in_call',
                defaultMessage: 'Voice messages cannot be recorded during an active call.',
            }), false);
            return;
        }
        try {
            await setAudioModeAsync(RECORDING_AUDIO_MODE);
            ownsAudioModeRef.current = true;
            if (!mountedRef.current || phaseRef.current !== 'paused' || recorderRef.current !== rec) {
                return;
            }
            if (getCurrentCall() || getGlobalCallsState().joiningChannelId) {
                return;
            }
            rec.record();
            hapticFeedback();
            setPhaseSafe('locked');
            startPolling();
        } catch (error) {
            logError('useVoiceRecorder.resumeRecording failed', getFullErrorMessage(error));
        }
    }, [intl, setPhaseSafe, showNotice, startPolling]);

    const cancelRecording = useCallback(async () => {
        if (startingRef.current) {
            pendingActionRef.current = 'cancel';
            genRef.current += 1;
        }
        hapticFeedback();
        await resetState(true);
    }, [resetState]);

    const lockRecording = useCallback(() => {
        if (startingRef.current) {
            pendingActionRef.current = 'lock';
            return;
        }
        if (phaseRef.current === 'holding') {
            hapticFeedback();
            setPhaseSafe('locked');
        }
    }, [setPhaseSafe]);

    const uploadAndPostVoiceNote = useCallback(async (uri: string, durationMs: number, waveform: number[]) => {
        const normalizedUri = pathWithPrefix('file://', uri);
        let fileSize = 0;
        try {
            const fileObj = new File(normalizedUri);
            fileSize = fileObj.size ?? 0;
        } catch (error) {
            logDebug('useVoiceRecorder: could not stat file', getFullErrorMessage(error));
        }

        if (fileSize <= 0) {
            deleteVoiceNoteFile(normalizedUri);
            throw new Error('empty_recording');
        }

        if (maxFileSize > 0 && fileSize > maxFileSize) {
            deleteVoiceNoteFile(normalizedUri);
            throw new Error('file_too_large');
        }

        const fileName = buildVoiceNoteFileName();
        const clientId = generateId();
        const extractedFile: ExtractedFileInfo = {
            id: '',
            clientId,
            localPath: normalizedUri,
            uri: normalizedUri,
            name: fileName,
            mime_type: VOICE_NOTE_MIME_TYPE,
            extension: VOICE_NOTE_EXTENSION,
            size: fileSize,
            width: 0,
            height: 0,
            has_preview_image: false,
            user_id: currentUserId,
        };

        const uploadedFile = await new Promise<FileInfo>((resolve, reject) => {
            const result = uploadFile(
                serverUrl,
                extractedFile,
                channelId,
                undefined,
                (response) => {
                    const data = response.data as {file_infos?: FileInfo[]} | undefined;
                    const info = data?.file_infos?.[0];
                    if (response.code === 201 && info) {
                        resolve({
                            ...info,
                            clientId,
                            localPath: normalizedUri,
                        });
                    } else {
                        reject(new Error(`upload_failed_${response.code}`));
                    }
                },
                (err) => {
                    reject(err instanceof Error ? err : new Error(getFullErrorMessage(err)));
                },
            );
            if ('error' in result && result.error) {
                reject(result.error);
            }
        });

        const voiceMeta: VoiceMessageMeta = {
            duration_ms: Math.round(durationMs),
            waveform,
        };

        const uploadedFileId = uploadedFile.id || clientId;
        const post = {
            user_id: currentUserId,
            channel_id: channelId,
            root_id: rootId,
            message: '',
            props: {
                voice_message: {
                    [uploadedFileId]: voiceMeta,
                },
            },
        } as unknown as Post;

        const created = await createPost(serverUrl, post, [uploadedFile]);
        if (created?.error) {
            throw created.error;
        }

        if (onPostCreated && created?.post?.id) {
            onPostCreated(created.post.root_id || created.post.id);
        }

        DeviceEventEmitter.emit(Events.POST_LIST_SCROLL_TO_BOTTOM, rootId ? Screens.THREAD : Screens.CHANNEL);
    }, [channelId, currentUserId, maxFileSize, onPostCreated, rootId, serverUrl]);

    const finishAndSend = useCallback(async () => {
        if (startingRef.current) {
            pendingActionRef.current = 'send';
            return;
        }

        if (phaseRef.current === 'idle' || phaseRef.current === 'sending') {
            return;
        }

        stopPolling();

        // Retry path for a previously captured recording whose upload/post failed
        if (failedRecordingRef.current) {
            const retryable = failedRecordingRef.current;
            setPhaseSafe('sending');
            try {
                await uploadAndPostVoiceNote(retryable.uri, retryable.durationMs, retryable.waveform);
                failedRecordingRef.current = null;
                hapticFeedback();
                samplesRef.current = [];
                elapsedRef.current = 0;
                if (mountedRef.current) {
                    setElapsedMs(0);
                    setLiveLevels(new Array(LIVE_WAVEFORM_BARS).fill(14));
                    setCanResume(true);
                }
                setPhaseSafe('idle');
            } catch (error) {
                const message = getFullErrorMessage(error);
                logError('useVoiceRecorder.retryUploadAndPost failed', message);
                if (!mountedRef.current) {
                    deleteVoiceNoteFile(retryable.uri);
                    failedRecordingRef.current = null;
                    return;
                }
                if (message.includes('file_too_large') || message.includes('empty_recording')) {
                    failedRecordingRef.current = null;
                    await resetState(false);
                } else {
                    setPhaseSafe('paused');
                    showNotice(intl.formatMessage({
                        id: 'mobile.voice_note.send_error',
                        defaultMessage: 'Failed to send voice message. Tap Send to retry.',
                    }), true);
                }
            }
            return;
        }

        const rec = recorderRef.current;
        if (!rec) {
            await resetState(true);
            return;
        }

        let durationMs = elapsedRef.current;
        try {
            const status = rec.getStatus();
            if (typeof status.durationMillis === 'number' && status.durationMillis > durationMs) {
                durationMs = status.durationMillis;
            }
        } catch {
            // Fall back to last polled duration
        }

        if (durationMs < VOICE_NOTE_MIN_DURATION_MS) {
            await resetState(true);
            showNotice(intl.formatMessage({
                id: 'mobile.voice_note.hold_to_record_hint',
                defaultMessage: 'Hold to record, slide up to lock',
            }), false);
            return;
        }

        setPhaseSafe('sending');
        const waveform = normalizeWaveform(samplesRef.current, VOICE_NOTE_WAVEFORM_BARS);

        if (statusSubRef.current) {
            statusSubRef.current.remove();
            statusSubRef.current = null;
        }
        let uri = rec.uri;
        recorderRef.current = null;
        try {
            await rec.stop();
            uri = rec.uri ?? uri;
        } catch (error) {
            logError('useVoiceRecorder.stop failed', getFullErrorMessage(error));
        }
        try {
            rec.release();
        } catch {
            // Ignore
        }
        VoiceAudioStore.setRecording(false);
        await restoreAudioSession();

        if (!uri) {
            await resetState(false);
            showNotice(intl.formatMessage({
                id: 'mobile.voice_note.record_error',
                defaultMessage: 'Unable to save voice message. Please try again.',
            }), true);
            return;
        }

        try {
            await uploadAndPostVoiceNote(uri, durationMs, waveform);
            hapticFeedback();
            samplesRef.current = [];
            elapsedRef.current = 0;
            if (mountedRef.current) {
                setElapsedMs(0);
                setLiveLevels(new Array(LIVE_WAVEFORM_BARS).fill(14));
                setCanResume(true);
            }
            setPhaseSafe('idle');
        } catch (error) {
            const message = getFullErrorMessage(error);
            logError('useVoiceRecorder.uploadAndPost failed', message);
            if (!mountedRef.current) {
                deleteVoiceNoteFile(uri);
                return;
            }
            if (message.includes('file_too_large')) {
                showNotice(intl.formatMessage({
                    id: 'mobile.voice_note.file_too_large',
                    defaultMessage: 'Voice message exceeds the maximum file size limit.',
                }), true);
                await resetState(false);
            } else if (message.includes('empty_recording')) {
                showNotice(intl.formatMessage({
                    id: 'mobile.voice_note.record_error',
                    defaultMessage: 'Unable to save voice message. Please try again.',
                }), true);
                await resetState(false);
            } else {
                // Keep captured audio on disk in paused/retryable state so transient upload errors never lose the take
                failedRecordingRef.current = {uri, durationMs, waveform};
                if (mountedRef.current) {
                    setCanResume(false);
                }
                setPhaseSafe('paused');
                showNotice(intl.formatMessage({
                    id: 'mobile.voice_note.send_error',
                    defaultMessage: 'Failed to send voice message. Tap Send to retry.',
                }), true);
            }
        }
    }, [intl, resetState, restoreAudioSession, setPhaseSafe, showNotice, stopPolling, uploadAndPostVoiceNote]);

    const startRecording = useCallback(async (initialPhase: 'holding' | 'locked' = 'holding') => {
        if (phaseRef.current !== 'idle' || startingRef.current) {
            return;
        }

        if (getCurrentCall() || getGlobalCallsState().joiningChannelId) {
            showNotice(intl.formatMessage({
                id: 'mobile.voice_note.unavailable_in_call',
                defaultMessage: 'Voice messages cannot be recorded during an active call.',
            }), false);
            return;
        }

        if (VoiceAudioStore.isRecording()) {
            return;
        }

        startingRef.current = true;
        pendingActionRef.current = 'none';
        const gen = ++genRef.current;

        const granted = await requestMicrophonePermission(intl);
        if (gen !== genRef.current) {
            return;
        }
        const actionAfterPermission = pendingActionRef.current as 'none' | 'cancel' | 'send' | 'lock';
        if (
            !granted ||
            !mountedRef.current ||
            actionAfterPermission === 'cancel' ||
            getCurrentCall() ||
            getGlobalCallsState().joiningChannelId
        ) {
            startingRef.current = false;
            return;
        }

        if (actionAfterPermission === 'send') {
            startingRef.current = false;
            showNotice(intl.formatMessage({
                id: 'mobile.voice_note.hold_to_record_hint',
                defaultMessage: 'Hold to record, slide up to lock',
            }), false);
            return;
        }

        setPhaseSafe(actionAfterPermission === 'lock' ? 'locked' : initialPhase);
        VoiceAudioStore.setRecording(true);
        preparingRef.current = true;

        let localRecorder: AudioRecorder | null = null;
        try {
            await setAudioModeAsync(RECORDING_AUDIO_MODE);
            if (gen !== genRef.current) {
                if (!VoiceAudioStore.isRecording() && !getCurrentCall() && !getGlobalCallsState().joiningChannelId) {
                    setAudioModeAsync(IDLE_AUDIO_MODE).catch((err) => {
                        logDebug('useVoiceRecorder.staleAudioModeReset failed', getFullErrorMessage(err));
                    });
                    setIsAudioActiveAsync(false).catch((err) => {
                        logDebug('useVoiceRecorder.staleAudioInactive failed', getFullErrorMessage(err));
                    });
                }
                return;
            }
            ownsAudioModeRef.current = true;

            localRecorder = createFreshRecorder();
            await localRecorder.prepareToRecordAsync();

            if (gen !== genRef.current) {
                localRecorder.release();
                return;
            }

            preparingRef.current = false;
            const actionAfterPrepare = pendingActionRef.current as 'none' | 'cancel' | 'send' | 'lock';
            if (
                !mountedRef.current ||
                actionAfterPrepare === 'cancel' ||
                getCurrentCall() ||
                getGlobalCallsState().joiningChannelId
            ) {
                localRecorder.release();
                VoiceAudioStore.setRecording(false);
                await restoreAudioSession();
                startingRef.current = false;
                setPhaseSafe('idle');
                return;
            }

            if (actionAfterPrepare === 'send') {
                localRecorder.release();
                VoiceAudioStore.setRecording(false);
                await restoreAudioSession();
                startingRef.current = false;
                setPhaseSafe('idle');
                showNotice(intl.formatMessage({
                    id: 'mobile.voice_note.hold_to_record_hint',
                    defaultMessage: 'Hold to record, slide up to lock',
                }), false);
                return;
            }

            const recorder = localRecorder;
            const targetPhase = actionAfterPrepare === 'lock' ? 'locked' : initialPhase;
            pendingActionRef.current = 'none';

            recorderRef.current = recorder;
            failedRecordingRef.current = null;
            samplesRef.current = [];
            elapsedRef.current = 0;

            // Defense-in-depth: if iOS audio interruption recovery ever resumes a paused recorder, pause it immediately
            if (typeof recorder.addListener === 'function') {
                statusSubRef.current = recorder.addListener('recordingStatusUpdate', (status) => {
                    if (phaseRef.current === 'paused' && status?.isFinished === false && recorderRef.current === recorder) {
                        try {
                            if (recorder.getStatus()?.isRecording) {
                                recorder.pause();
                            }
                        } catch {
                            // Ignore
                        }
                    }
                });
            }

            recorder.record();
            hapticFeedback();
            startingRef.current = false;

            if (mountedRef.current) {
                setElapsedMs(0);
                setLiveLevels(new Array(LIVE_WAVEFORM_BARS).fill(14));
                setCanResume(true);
            }
            setPhaseSafe(targetPhase);
            startPolling();
        } catch (error) {
            if (gen !== genRef.current) {
                try {
                    localRecorder?.release();
                } catch {
                    // Ignore
                }
                return;
            }
            preparingRef.current = false;
            try {
                if (localRecorder && recorderRef.current !== localRecorder) {
                    localRecorder.release();
                }
            } catch {
                // Ignore
            }
            logError('useVoiceRecorder.startRecording failed', getFullErrorMessage(error));
            startingRef.current = false;
            await resetState(true);
            showNotice(intl.formatMessage({
                id: 'mobile.voice_note.record_error',
                defaultMessage: 'Unable to start voice recording. Please try again.',
            }), true);
        }
    }, [intl, resetState, restoreAudioSession, setPhaseSafe, showNotice, startPolling]);

    // Pause when app backgrounds (or cancel if backgrounded during native recorder preparation)
    useEffect(() => {
        const sub = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'active') {
                return;
            }
            if (preparingRef.current) {
                pendingActionRef.current = 'cancel';
            } else if (phaseRef.current === 'holding' || phaseRef.current === 'locked') {
                pauseRecording();
            }
        });
        return () => sub.remove();
    }, [pauseRecording]);

    // Pause if a Calls call starts mid-recording
    useEffect(() => {
        const sub = observeCurrentCall().subscribe((call) => {
            if (call && (phaseRef.current === 'holding' || phaseRef.current === 'locked')) {
                pauseRecording();
            }
        });
        return () => sub.unsubscribe();
    }, [pauseRecording]);

    // Clean up on unmount
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (noticeTimerRef.current) {
                clearTimeout(noticeTimerRef.current);
            }
            releaseRecorder(true);
        };
    }, [releaseRecorder]);

    return {
        phase,
        isActive: phase !== 'idle',
        canResume,
        elapsedMs,
        liveLevels,
        notice,
        startHold: () => startRecording('holding'),
        startLocked: () => startRecording('locked'),
        lockRecording,
        pauseRecording,
        resumeRecording,
        cancelRecording,
        finishAndSend,
    };
}
