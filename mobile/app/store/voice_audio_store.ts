// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {BehaviorSubject} from 'rxjs';

import {VOICE_PLAYBACK_RATES, type VoicePlaybackRate} from '@utils/file/voice_note';

/**
 * Coordinates voice message recording and inline audio playback across the mobile app:
 * - Only one audio player plays at a time.
 * - Starting a voice recording pauses any active audio player and signals react-native-video
 *   instances to stop managing the iOS audio session (preventing microphone silence).
 * - Shares the selected playback speed (1x / 1.5x / 2x) across all audio attachments.
 */
class VoiceAudioStoreSingleton {
    private recordingSubject = new BehaviorSubject<boolean>(false);
    private activePlayerIdSubject = new BehaviorSubject<string | null>(null);
    private playbackRateSubject = new BehaviorSubject<VoicePlaybackRate>(1);

    isRecording = () => this.recordingSubject.getValue();

    observeRecording = () => this.recordingSubject.asObservable();

    setRecording = (recording: boolean) => {
        if (recording) {
            this.activePlayerIdSubject.next(null);
        }
        if (this.recordingSubject.getValue() !== recording) {
            this.recordingSubject.next(recording);
        }
    };

    getActivePlayerId = () => this.activePlayerIdSubject.getValue();

    observeActivePlayerId = () => this.activePlayerIdSubject.asObservable();

    setActivePlayerId = (playerId: string | null) => {
        if (this.activePlayerIdSubject.getValue() !== playerId) {
            this.activePlayerIdSubject.next(playerId);
        }
    };

    getPlaybackRate = () => this.playbackRateSubject.getValue();

    observePlaybackRate = () => this.playbackRateSubject.asObservable();

    cyclePlaybackRate = (): VoicePlaybackRate => {
        const current = this.playbackRateSubject.getValue();
        const idx = VOICE_PLAYBACK_RATES.indexOf(current);
        const next = VOICE_PLAYBACK_RATES[(idx + 1) % VOICE_PLAYBACK_RATES.length];
        this.playbackRateSubject.next(next);
        return next;
    };

    setPlaybackRate = (rate: VoicePlaybackRate) => {
        if (this.playbackRateSubject.getValue() !== rate) {
            this.playbackRateSubject.next(rate);
        }
    };
}

const VoiceAudioStore = new VoiceAudioStoreSingleton();
export default VoiceAudioStore;
