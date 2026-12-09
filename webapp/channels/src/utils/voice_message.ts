// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {FileInfo} from '@mattermost/types/files';
import type {Post} from '@mattermost/types/posts';

import {FileTypes} from 'utils/constants';
import {getFileType} from 'utils/utils';

export const VOICE_MESSAGE_MIN_DURATION_MS = 600;
export const VOICE_MESSAGE_MAX_DURATION_MS = 300_000; // 5 minutes
export const VOICE_MESSAGE_WAVEFORM_BARS = 36;
export const VOICE_MESSAGE_PLAYBACK_RATES = [1, 1.5, 2] as const;
export type VoicePlaybackRate = (typeof VOICE_MESSAGE_PLAYBACK_RATES)[number];

export type VoiceMessageMeta = {
    duration_ms?: number;
    waveform?: number[];
};

const PLAYBACK_RATE_STORAGE_KEY = 'bettermost_voice_playback_rate';
const MAX_WAVEFORM_CACHE_ENTRIES = 200;

const EXTRA_AUDIO_EXTENSIONS = new Set(['m4a', 'opus', 'weba', 'oga']);

const PREFERRED_RECORDING_FORMATS: Array<{mimeType: string; extension: string}> = [
    {mimeType: 'audio/mp4;codecs=mp4a.40.2', extension: 'm4a'},
    {mimeType: 'audio/mp4', extension: 'm4a'},
    {mimeType: 'audio/ogg;codecs=opus', extension: 'ogg'},
    {mimeType: 'audio/webm;codecs=opus', extension: 'webm'},
    {mimeType: 'audio/webm', extension: 'webm'},
];

/**
 * Determines whether a FileInfo represents an audio attachment.
 * Checks MIME type first so audio/webm recordings are classified as audio rather than video.
 */
export function isAudioFile(fileInfo?: Pick<FileInfo, 'extension' | 'mime_type'> | null): boolean {
    if (!fileInfo) {
        return false;
    }

    const mime = fileInfo.mime_type?.toLowerCase().trim() || '';
    if (mime.startsWith('audio/')) {
        return true;
    }

    const ext = fileInfo.extension?.toLowerCase().replace(/^\./, '') || '';
    if (!ext) {
        return false;
    }

    if (EXTRA_AUDIO_EXTENSIONS.has(ext)) {
        return true;
    }

    return getFileType(ext) === FileTypes.AUDIO;
}

/**
 * Selects the best supported MediaRecorder audio format for the current browser.
 * Prefers AAC-in-MP4 (.m4a) for universal native playback across iOS, Android, Safari, Chrome, and Electron,
 * with Opus (.ogg / .webm) fallback for Firefox and Chromium builds without AAC encoding.
 */
export function selectVoiceRecorderFormat(): {mimeType: string; extension: string} | null {
    if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined') {
        return null;
    }

    if (typeof MediaRecorder.isTypeSupported !== 'function') {
        return {mimeType: 'audio/webm', extension: 'webm'};
    }

    for (const candidate of PREFERRED_RECORDING_FORMATS) {
        try {
            if (MediaRecorder.isTypeSupported(candidate.mimeType)) {
                return candidate;
            }
        } catch {
            // Ignore browser quirks when probing codec strings
        }
    }

    return null;
}

export function isVoiceRecordingSupported(): boolean {
    return Boolean(
        typeof navigator !== 'undefined' &&
        typeof navigator.mediaDevices?.getUserMedia === 'function' &&
        typeof MediaRecorder !== 'undefined' &&
        selectVoiceRecorderFormat() !== null,
    );
}

export function buildVoiceMessageFileName(extension: string, now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const cleanExt = extension.replace(/^\./, '') || 'm4a';
    return `voice-message-${datePart}-${timePart}.${cleanExt}`;
}

export function formatVoiceDuration(ms: number): string {
    const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const totalSeconds = Math.floor(safeMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Normalizes a sequence of amplitude samples (0..1 or 0..100) into `barCount` integer heights in [10, 100].
 */
export function normalizeWaveform(samples: number[], barCount = VOICE_MESSAGE_WAVEFORM_BARS): number[] {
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
            result.push(Math.max(10, Math.min(100, Math.round(10 + (blended * 90)))));
        }
    } else {
        for (let i = 0; i < barCount; i++) {
            const pos = (i / Math.max(1, barCount - 1)) * (sanitized.length - 1);
            const low = Math.floor(pos);
            const high = Math.min(sanitized.length - 1, Math.ceil(pos));
            const frac = pos - low;
            const interp = (sanitized[low] * (1 - frac)) + (sanitized[high] * frac);
            const normalized = interp * scale;
            result.push(Math.max(10, Math.min(100, Math.round(10 + (normalized * 90)))));
        }
    }

    return result;
}

/**
 * Generates a deterministic organic-looking waveform for audio files without recorded waveform props.
 */
export function generateFallbackWaveform(seed: string, barCount = VOICE_MESSAGE_WAVEFORM_BARS): number[] {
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

/**
 * Extracts validated voice message metadata for a specific file from post.props.voice_message.
 */
export function extractVoiceMessageMeta(post: Pick<Post, 'props'> | undefined, fileId: string): VoiceMessageMeta | undefined {
    const voiceMap = post?.props?.voice_message;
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
            map((v) => Math.max(8, Math.min(100, Math.round(v))));
        if (numeric.length > 0) {
            meta.waveform = numeric.length === VOICE_MESSAGE_WAVEFORM_BARS ? numeric : normalizeWaveform(numeric, VOICE_MESSAGE_WAVEFORM_BARS);
        }
    }

    return (meta.duration_ms || meta.waveform) ? meta : undefined;
}

const decodedWaveformCache = new Map<string, number[]>();
const pendingWaveformDecodes = new Map<string, Promise<number[] | null>>();

function getAudioContextConstructor(): typeof AudioContext | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    return window.AudioContext || (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
}

export async function decodeAudioBufferToWaveform(
    arrayBuffer: ArrayBuffer,
    barCount = VOICE_MESSAGE_WAVEFORM_BARS,
): Promise<number[] | null> {
    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) {
        return null;
    }

    const ctx = new AudioCtx();
    try {
        const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
        const channelData = audioBuffer.getChannelData(0);
        if (!channelData.length) {
            return null;
        }

        const blockSize = Math.max(1, Math.floor(channelData.length / barCount));
        const peaks: number[] = [];
        for (let i = 0; i < barCount; i++) {
            const start = i * blockSize;
            const end = i === barCount - 1 ? channelData.length : Math.min(channelData.length, start + blockSize);
            let sumSq = 0;
            let peak = 0;
            for (let j = start; j < end; j++) {
                const abs = Math.abs(channelData[j]);
                if (abs > peak) {
                    peak = abs;
                }
                sumSq += abs * abs;
            }
            const rms = Math.sqrt(sumSq / Math.max(1, end - start));
            peaks.push((peak * 0.65) + (rms * 0.35));
        }
        return normalizeWaveform(peaks, barCount);
    } catch {
        return null;
    } finally {
        ctx.close().catch(() => {});
    }
}

/**
 * Lazily fetches and decodes an audio URL to compute a real acoustic waveform, cached by fileId.
 */
export function loadDecodedWaveform(fileId: string, url: string, barCount = VOICE_MESSAGE_WAVEFORM_BARS): Promise<number[] | null> {
    const cached = decodedWaveformCache.get(fileId);
    if (cached) {
        return Promise.resolve(cached);
    }

    const inFlight = pendingWaveformDecodes.get(fileId);
    if (inFlight) {
        return inFlight;
    }

    const promise = (async () => {
        try {
            const response = await fetch(url, {credentials: 'same-origin'});
            if (!response.ok) {
                return null;
            }
            const buffer = await response.arrayBuffer();
            const bars = await decodeAudioBufferToWaveform(buffer, barCount);
            if (bars) {
                if (decodedWaveformCache.size >= MAX_WAVEFORM_CACHE_ENTRIES) {
                    const oldestKey = decodedWaveformCache.keys().next().value;
                    if (oldestKey) {
                        decodedWaveformCache.delete(oldestKey);
                    }
                }
                decodedWaveformCache.set(fileId, bars);
            }
            return bars;
        } catch {
            return null;
        } finally {
            pendingWaveformDecodes.delete(fileId);
        }
    })();

    pendingWaveformDecodes.set(fileId, promise);
    return promise;
}

// --- Cross-component audio playback & recording coordination ---

type PlaybackListener = (activeId: string | null) => void;
type RateListener = (rate: VoicePlaybackRate) => void;
type RecorderListener = (activeRecorderId: string | null) => void;

class VoicePlaybackCoordinator {
    private activePlayerId: string | null = null;
    private playbackListeners = new Set<PlaybackListener>();
    private rateListeners = new Set<RateListener>();
    private rate: VoicePlaybackRate = this.loadRate();

    private loadRate(): VoicePlaybackRate {
        try {
            const saved = typeof localStorage === 'undefined' ? 1 : Number(localStorage.getItem(PLAYBACK_RATE_STORAGE_KEY));
            if ((VOICE_MESSAGE_PLAYBACK_RATES as readonly number[]).includes(saved)) {
                return saved as VoicePlaybackRate;
            }
        } catch {
            // Ignore storage access errors
        }
        return 1;
    }

    public getActivePlayerId(): string | null {
        return this.activePlayerId;
    }

    public setActivePlayer(id: string | null): void {
        if (this.activePlayerId === id) {
            return;
        }
        this.activePlayerId = id;
        this.playbackListeners.forEach((listener) => listener(id));
    }

    public stopAll(): void {
        this.setActivePlayer(null);
    }

    public subscribeActivePlayer(listener: PlaybackListener): () => void {
        this.playbackListeners.add(listener);
        return () => {
            this.playbackListeners.delete(listener);
        };
    }

    public getPlaybackRate(): VoicePlaybackRate {
        return this.rate;
    }

    public cyclePlaybackRate(): VoicePlaybackRate {
        const idx = VOICE_MESSAGE_PLAYBACK_RATES.indexOf(this.rate);
        const next = VOICE_MESSAGE_PLAYBACK_RATES[(idx + 1) % VOICE_MESSAGE_PLAYBACK_RATES.length];
        this.setPlaybackRate(next);
        return next;
    }

    public setPlaybackRate(next: VoicePlaybackRate): void {
        if (this.rate === next) {
            return;
        }
        this.rate = next;
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, String(next));
            }
        } catch {
            // Ignore storage access errors
        }
        this.rateListeners.forEach((listener) => listener(next));
    }

    public subscribePlaybackRate(listener: RateListener): () => void {
        this.rateListeners.add(listener);
        return () => {
            this.rateListeners.delete(listener);
        };
    }
}

class VoiceRecorderCoordinator {
    private activeRecorderId: string | null = null;
    private listeners = new Set<RecorderListener>();

    public getActiveRecorderId(): string | null {
        return this.activeRecorderId;
    }

    public claim(id: string): boolean {
        if (this.activeRecorderId && this.activeRecorderId !== id) {
            return false;
        }
        this.activeRecorderId = id;
        voicePlaybackCoordinator.stopAll();
        this.listeners.forEach((listener) => listener(id));
        return true;
    }

    public release(id: string): void {
        if (this.activeRecorderId !== id) {
            return;
        }
        this.activeRecorderId = null;
        this.listeners.forEach((listener) => listener(null));
    }

    public subscribe(listener: RecorderListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
}

export const voicePlaybackCoordinator = new VoicePlaybackCoordinator();
export const voiceRecorderCoordinator = new VoiceRecorderCoordinator();
