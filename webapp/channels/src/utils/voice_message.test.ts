// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {Post} from '@mattermost/types/posts';

import {
    VOICE_MESSAGE_WAVEFORM_BARS,
    buildVoiceMessageFileName,
    extractVoiceMessageMeta,
    formatVoiceDuration,
    generateFallbackWaveform,
    isAudioFile,
    normalizeWaveform,
    voicePlaybackCoordinator,
    voiceRecorderCoordinator,
} from './voice_message';

describe('utils/voice_message', () => {
    describe('isAudioFile', () => {
        test('recognizes audio MIME types including audio/webm', () => {
            expect(isAudioFile({extension: 'webm', mime_type: 'audio/webm'})).toBe(true);
            expect(isAudioFile({extension: 'm4a', mime_type: 'audio/mp4'})).toBe(true);
            expect(isAudioFile({extension: 'ogg', mime_type: 'audio/ogg;codecs=opus'})).toBe(true);
        });

        test('does not misclassify video/webm as audio', () => {
            expect(isAudioFile({extension: 'webm', mime_type: 'video/webm'})).toBe(false);
            expect(isAudioFile({extension: 'mp4', mime_type: 'video/mp4'})).toBe(false);
        });

        test('falls back to extension when mime_type is empty', () => {
            expect(isAudioFile({extension: 'm4a', mime_type: ''})).toBe(true);
            expect(isAudioFile({extension: 'mp3', mime_type: ''})).toBe(true);
            expect(isAudioFile({extension: 'opus', mime_type: ''})).toBe(true);
            expect(isAudioFile({extension: 'png', mime_type: ''})).toBe(false);
        });
    });

    describe('buildVoiceMessageFileName & formatVoiceDuration', () => {
        test('formats timestamped filename', () => {
            const name = buildVoiceMessageFileName('m4a', new Date(2026, 11, 10, 9, 5, 7));
            expect(name).toBe('voice-message-20261210-090507.m4a');
        });

        test('formats m:ss durations safely', () => {
            expect(formatVoiceDuration(0)).toBe('0:00');
            expect(formatVoiceDuration(-100)).toBe('0:00');
            expect(formatVoiceDuration(9_500)).toBe('0:09');
            expect(formatVoiceDuration(125_000)).toBe('2:05');
        });
    });

    describe('waveform utilities', () => {
        test('normalizes samples to requested bar count in [10, 100]', () => {
            const bars = normalizeWaveform([0, 0.2, 0.5, 1.0, 0.3], 12);
            expect(bars).toHaveLength(12);
            bars.forEach((v) => {
                expect(v).toBeGreaterThanOrEqual(10);
                expect(v).toBeLessThanOrEqual(100);
            });
            expect(Math.max(...bars)).toBeGreaterThanOrEqual(90);
        });

        test('generates deterministic fallback waveforms per seed', () => {
            const a = generateFallbackWaveform('file-1', 24);
            const b = generateFallbackWaveform('file-1', 24);
            const c = generateFallbackWaveform('file-2', 24);
            expect(a).toEqual(b);
            expect(a).not.toEqual(c);
            expect(a).toHaveLength(24);
        });

        test('extracts and sanitizes voice metadata from post.props', () => {
            const post = {
                props: {
                    voice_message: {
                        f1: {
                            duration_ms: 14200,
                            waveform: [15, 50, 95, 20],
                        },
                    },
                },
            } as unknown as Post;

            const meta = extractVoiceMessageMeta(post, 'f1');
            expect(meta?.duration_ms).toBe(14200);
            expect(meta?.waveform).toHaveLength(VOICE_MESSAGE_WAVEFORM_BARS);
            expect(extractVoiceMessageMeta(post, 'missing')).toBeUndefined();
        });
    });

    describe('coordinators', () => {
        test('coordinates exclusive playback and shared speed', () => {
            const seen: Array<string | null> = [];
            const unsub = voicePlaybackCoordinator.subscribeActivePlayer((id) => seen.push(id));
            voicePlaybackCoordinator.setActivePlayer('p1');
            voicePlaybackCoordinator.setActivePlayer('p2');
            expect(seen).toEqual(['p1', 'p2']);

            voicePlaybackCoordinator.setPlaybackRate(1);
            expect(voicePlaybackCoordinator.cyclePlaybackRate()).toBe(1.5);
            expect(voicePlaybackCoordinator.cyclePlaybackRate()).toBe(2);
            expect(voicePlaybackCoordinator.cyclePlaybackRate()).toBe(1);
            unsub();
            voicePlaybackCoordinator.stopAll();
        });

        test('allows only one active recorder and stops playback on claim', () => {
            voicePlaybackCoordinator.setActivePlayer('p1');
            expect(voiceRecorderCoordinator.claim('r1')).toBe(true);
            expect(voicePlaybackCoordinator.getActivePlayerId()).toBeNull();
            expect(voiceRecorderCoordinator.claim('r2')).toBe(false);
            voiceRecorderCoordinator.release('r1');
            expect(voiceRecorderCoordinator.claim('r2')).toBe(true);
            voiceRecorderCoordinator.release('r2');
        });
    });
});
