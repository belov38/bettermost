// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {File} from 'expo-file-system';

import {logDebug} from '@utils/log';

export const VOICE_NOTE_MIN_DURATION_MS = 600;
export const VOICE_NOTE_MAX_DURATION_MS = 300_000; // 5 minutes
export const VOICE_NOTE_EXTENSION = 'm4a';
export const VOICE_NOTE_MIME_TYPE = 'audio/mp4';
export const VOICE_NOTE_BIT_RATE = 64_000;
export const VOICE_NOTE_CHANNELS = 1;
export const VOICE_NOTE_WAVEFORM_BARS = 32;
export const VOICE_PLAYBACK_RATES = [1, 1.5, 2] as const;

export type VoicePlaybackRate = (typeof VOICE_PLAYBACK_RATES)[number];

export type VoiceMessageMeta = {
    duration_ms?: number;
    waveform?: number[];
};

export function buildVoiceNoteFileName(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `voice-message-${datePart}-${timePart}.${VOICE_NOTE_EXTENSION}`;
}

export function formatVoiceDuration(ms: number): string {
    const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const totalSeconds = Math.floor(safeMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Converts native metering in dBFS (typically -60..0) to a perceptual 0..1 amplitude.
 */
export function meteringToNormalizedLevel(meteringDb: number | undefined): number {
    if (typeof meteringDb !== 'number' || !Number.isFinite(meteringDb)) {
        return 0.14;
    }
    const minDb = -55;
    const clamped = Math.max(minDb, Math.min(0, meteringDb));
    const linear = (clamped - minDb) / Math.abs(minDb);
    return Math.max(0.08, Math.min(1, Math.pow(linear, 1.25)));
}

/**
 * Normalizes a sequence of amplitude samples into `barCount` integer percentages in [12, 100].
 */
export function normalizeWaveform(samples: number[], barCount = VOICE_NOTE_WAVEFORM_BARS): number[] {
    if (!samples.length || barCount <= 0) {
        return new Array(Math.max(0, barCount)).fill(18);
    }

    const sanitized = samples.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
    const maxVal = Math.max(...sanitized);
    const scale = maxVal > 0 ? 1 / maxVal : 0;

    const result: number[] = [];
    if (sanitized.length >= barCount) {
        const bucketSize = sanitized.length / barCount;
        for (let i = 0; i < barCount; i++) {
            const start = Math.floor(i * bucketSize);
            const end = Math.max(start + 1, Math.floor((i + 1) * bucketSize));
            let peak = 0;
            let sum = 0;
            for (let j = start; j < end && j < sanitized.length; j++) {
                const v = sanitized[j];
                if (v > peak) {
                    peak = v;
                }
                sum += v;
            }
            const avg = sum / Math.max(1, end - start);
            const blended = ((peak * 0.7) + (avg * 0.3)) * scale;
            result.push(Math.max(12, Math.min(100, Math.round(12 + (blended * 88)))));
        }
    } else {
        for (let i = 0; i < barCount; i++) {
            const pos = (i / Math.max(1, barCount - 1)) * (sanitized.length - 1);
            const low = Math.floor(pos);
            const high = Math.min(sanitized.length - 1, Math.ceil(pos));
            const frac = pos - low;
            const interp = (sanitized[low] * (1 - frac)) + (sanitized[high] * frac);
            const normalized = interp * scale;
            result.push(Math.max(12, Math.min(100, Math.round(12 + (normalized * 88)))));
        }
    }

    return result;
}

/**
 * Deterministic organic fallback waveform for audio files without recorded waveform metadata.
 */
export function generateFallbackWaveform(seed: string, barCount = VOICE_NOTE_WAVEFORM_BARS): number[] {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }

    const bars: number[] = [];
    for (let i = 0; i < barCount; i++) {
        hash ^= hash << 13;
        hash ^= hash >>> 17;
        hash ^= hash << 5;
        const raw = (Math.abs(hash) % 1000) / 1000;
        const envelope = 0.55 + (0.45 * Math.sin((i / Math.max(1, barCount - 1)) * Math.PI));
        bars.push(Math.max(14, Math.min(92, Math.round((16 + (raw * 76)) * envelope))));
    }
    return bars;
}

export function extractVoiceMessageMeta(postProps: Record<string, unknown> | undefined, fileId?: string): VoiceMessageMeta | undefined {
    if (!postProps || !fileId) {
        return undefined;
    }

    const voiceMap = postProps.voice_message;
    if (!voiceMap || typeof voiceMap !== 'object') {
        return undefined;
    }

    const entry = (voiceMap as Record<string, unknown>)[fileId];
    if (!entry || typeof entry !== 'object') {
        return undefined;
    }

    const record = entry as Record<string, unknown>;
    const meta: VoiceMessageMeta = {};

    if (typeof record.duration_ms === 'number' && Number.isFinite(record.duration_ms) && record.duration_ms > 0) {
        meta.duration_ms = record.duration_ms;
    }

    if (Array.isArray(record.waveform) && record.waveform.length > 0) {
        const numeric = record.waveform.
            slice(0, 128).
            filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).
            map((v) => Math.max(10, Math.min(100, Math.round(v))));
        if (numeric.length > 0) {
            meta.waveform = numeric.length === VOICE_NOTE_WAVEFORM_BARS ? numeric : normalizeWaveform(numeric, VOICE_NOTE_WAVEFORM_BARS);
        }
    }

    return (meta.duration_ms || meta.waveform) ? meta : undefined;
}

export function deleteVoiceNoteFile(uri: string | null | undefined): void {
    if (!uri) {
        return;
    }
    try {
        const file = new File(uri);
        if (file.exists) {
            file.delete();
        }
    } catch (error) {
        logDebug('deleteVoiceNoteFile failed', error);
    }
}
