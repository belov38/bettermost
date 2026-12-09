// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import VoiceAudioStore from '@store/voice_audio_store';

import {
    VOICE_NOTE_WAVEFORM_BARS,
    buildVoiceNoteFileName,
    extractVoiceMessageMeta,
    formatVoiceDuration,
    generateFallbackWaveform,
    meteringToNormalizedLevel,
    normalizeWaveform,
} from './voice_note';

describe('utils/file/voice_note', () => {
    it('builds timestamped .m4a filenames', () => {
        expect(buildVoiceNoteFileName(new Date(2026, 11, 10, 8, 4, 2))).toBe('voice-message-20261210-080402.m4a');
    });

    it('formats durations as m:ss', () => {
        expect(formatVoiceDuration(0)).toBe('0:00');
        expect(formatVoiceDuration(7_200)).toBe('0:07');
        expect(formatVoiceDuration(125_000)).toBe('2:05');
    });

    it('maps dBFS metering to 0.08..1 levels', () => {
        expect(meteringToNormalizedLevel(-60)).toBeCloseTo(0.08, 2);
        expect(meteringToNormalizedLevel(0)).toBe(1);
        expect(meteringToNormalizedLevel(-20)).toBeGreaterThan(0.4);
    });

    it('normalizes waveform samples into fixed bar count', () => {
        const bars = normalizeWaveform([0.1, 0.8, 0.4, 1.0, 0.2], VOICE_NOTE_WAVEFORM_BARS);
        expect(bars).toHaveLength(VOICE_NOTE_WAVEFORM_BARS);
        expect(Math.max(...bars)).toBeGreaterThanOrEqual(90);
        expect(Math.min(...bars)).toBeGreaterThanOrEqual(12);
    });

    it('extracts voice_message metadata from postProps', () => {
        const meta = extractVoiceMessageMeta({
            voice_message: {
                file1: {
                    duration_ms: 9300,
                    waveform: [20, 60, 90, 40],
                },
            },
        }, 'file1');
        expect(meta?.duration_ms).toBe(9300);
        expect(meta?.waveform).toHaveLength(VOICE_NOTE_WAVEFORM_BARS);
        expect(extractVoiceMessageMeta({}, 'file1')).toBeUndefined();
    });

    it('generates deterministic fallback waveforms', () => {
        expect(generateFallbackWaveform('abc')).toEqual(generateFallbackWaveform('abc'));
        expect(generateFallbackWaveform('abc')).not.toEqual(generateFallbackWaveform('xyz'));
    });

    it('coordinates playback speed and recording state via VoiceAudioStore', () => {
        VoiceAudioStore.setPlaybackRate(1);
        expect(VoiceAudioStore.cyclePlaybackRate()).toBe(1.5);
        expect(VoiceAudioStore.cyclePlaybackRate()).toBe(2);
        expect(VoiceAudioStore.cyclePlaybackRate()).toBe(1);

        VoiceAudioStore.setActivePlayerId('p1');
        VoiceAudioStore.setRecording(true);
        expect(VoiceAudioStore.isRecording()).toBe(true);
        expect(VoiceAudioStore.getActivePlayerId()).toBeNull();
        VoiceAudioStore.setRecording(false);
    });
});
