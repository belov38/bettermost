// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    DEFAULT_MAX_IMAGE_BYTES,
    MAX_COMPRESSIBLE_SOURCE_BYTES,
    MAX_CONCURRENT_IMAGE_COMPRESSIONS,
    isCompressibleImageFile,
    isHeicImageFile,
    prepareFilesForAttachment,
    prepareImageForAttachment,
    replaceExtensionForMimeType,
} from './image_compression';

function makeSizedFile(name: string, type: string, sizeBytes: number): File {
    const file = new File(['x'], name, {type});
    Object.defineProperty(file, 'size', {value: sizeBytes});
    return file;
}

describe('components/agent_harness/composer/image_compression', () => {
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    const originalOffscreenCanvas = globalThis.OffscreenCanvas;

    afterEach(() => {
        globalThis.createImageBitmap = originalCreateImageBitmap;
        globalThis.OffscreenCanvas = originalOffscreenCanvas;
        jest.restoreAllMocks();
    });

    test('identifies HEIC/HEIF and compressible raster image files accurately', () => {
        expect(isHeicImageFile({name: 'IMG_001.HEIC', type: 'image/heic'})).toBe(true);
        expect(isHeicImageFile({name: 'IMG_002.heif', type: ''})).toBe(true);
        expect(isHeicImageFile({name: 'IMG_003.heic', type: 'application/octet-stream'})).toBe(true);
        expect(isHeicImageFile({name: 'shot.png', type: 'image/png'})).toBe(false);

        expect(isCompressibleImageFile({name: 'shot.png', type: 'image/png'})).toBe(true);
        expect(isCompressibleImageFile({name: 'photo.jpg', type: 'image/jpeg'})).toBe(true);
        expect(isCompressibleImageFile({name: 'photo.heic', type: ''})).toBe(true);
        expect(isCompressibleImageFile({name: 'icon.svg', type: 'image/svg+xml'})).toBe(false);
        expect(isCompressibleImageFile({name: 'anim.gif', type: 'image/gif'})).toBe(false);
        expect(isCompressibleImageFile({name: 'notes.pdf', type: 'application/pdf'})).toBe(false);
    });

    test('replaces file extension for re-encoded MIME type', () => {
        expect(replaceExtensionForMimeType('screenshot.png', 'image/jpeg')).toBe('screenshot.jpg');
        expect(replaceExtensionForMimeType('photo.HEIC', 'image/jpeg')).toBe('photo.jpg');
        expect(replaceExtensionForMimeType('clipboard', 'image/jpeg')).toBe('clipboard.jpg');
        expect(replaceExtensionForMimeType('shot.png', 'image/webp')).toBe('shot.webp');
    });

    test('passes non-images and images within the 4 MiB budget through untouched', async () => {
        const pdf = makeSizedFile('report.pdf', 'application/pdf', 10 * 1024 * 1024);
        const smallPng = makeSizedFile('small.png', 'image/png', 512 * 1024);

        const pdfRes = await prepareImageForAttachment(pdf);
        expect(pdfRes).toEqual({ok: true, file: pdf, recompressed: false});

        const pngRes = await prepareImageForAttachment(smallPng);
        expect(pngRes).toEqual({ok: true, file: smallPng, recompressed: false});
    });

    test('refuses images exceeding the 50 MiB source safety ceiling', async () => {
        const huge = makeSizedFile('huge.png', 'image/png', MAX_COMPRESSIBLE_SOURCE_BYTES + 1);
        const res = await prepareImageForAttachment(huge);
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.reason).toBe('too-large');
            expect(res.warning).toMatch(/50 MB/i);
        }
    });

    test('downscales oversized images and walks JPEG quality ladder until under maxBytes', async () => {
        const drawImage = jest.fn();
        const fillRect = jest.fn();
        const close = jest.fn();
        const attemptedQualities: number[] = [];

        globalThis.createImageBitmap = jest.fn().mockResolvedValue({
            width: 4096,
            height: 2048,
            close,
        });

        class MockOffscreenCanvas {
            width: number;
            height: number;
            constructor(width: number, height: number) {
                this.width = width;
                this.height = height;
            }
            getContext() {
                return {fillStyle: '', fillRect, drawImage};
            }
            async convertToBlob(opts: {type: string; quality: number}) {
                attemptedQualities.push(opts.quality);
                const simulatedSize = opts.quality > 0.8 ? 5 * 1024 * 1024 : 2 * 1024 * 1024;
                const blob = new Blob(['jpeg-data'], {type: opts.type});
                Object.defineProperty(blob, 'size', {value: simulatedSize});
                return blob;
            }
        }
        (globalThis as unknown as {OffscreenCanvas: unknown}).OffscreenCanvas = MockOffscreenCanvas;

        const bigScreenshot = makeSizedFile('retina-shot.png', 'image/png', DEFAULT_MAX_IMAGE_BYTES + 1024);
        const res = await prepareImageForAttachment(bigScreenshot);

        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.recompressed).toBe(true);
            expect(res.file.name).toBe('retina-shot.jpg');
            expect(res.file.type).toBe('image/jpeg');
            expect(res.imageSize).toEqual({width: 2048, height: 1024});
        }
        expect(attemptedQualities).toEqual([0.92, 0.85, 0.78]);
        expect(fillRect).toHaveBeenCalledWith(0, 0, 2048, 1024);
        expect(close).toHaveBeenCalledTimes(1);
    });

    test('returns graceful conversion warning when browser cannot decode HEIC natively', async () => {
        globalThis.createImageBitmap = jest.fn().mockRejectedValue(new Error('Unsupported format'));
        (globalThis as unknown as {OffscreenCanvas: unknown}).OffscreenCanvas = class {
            getContext() {
                return {};
            }
        };

        const heicFile = makeSizedFile('IMG_1234.heic', 'image/heic', 500 * 1024);
        const batch = await prepareFilesForAttachment([
            heicFile,
            makeSizedFile('notes.txt', 'text/plain', 100),
        ]);

        expect(batch.files).toHaveLength(1);
        expect(batch.files[0].name).toBe('notes.txt');
        expect(batch.compressedCount).toBe(0);
        expect(batch.warnings).toHaveLength(1);
        expect(batch.warnings[0]).toMatch(/HEIC\/HEIF/i);
        expect(batch.warnings[0]).toMatch(/JPG or PNG/i);
    });

    test('converts HEIC to JPEG when browser supports native decoding', async () => {
        const close = jest.fn();
        globalThis.createImageBitmap = jest.fn().mockResolvedValue({
            width: 1200,
            height: 900,
            close,
        });
        class MockOffscreenCanvas {
            getContext() {
                return {fillStyle: '', fillRect: jest.fn(), drawImage: jest.fn()};
            }
            async convertToBlob(opts: {type: string}) {
                return new Blob(['converted-jpeg'], {type: opts.type});
            }
        }
        (globalThis as unknown as {OffscreenCanvas: unknown}).OffscreenCanvas = MockOffscreenCanvas;

        const heicFile = makeSizedFile('photo.HEIF', '', 400 * 1024);
        const res = await prepareImageForAttachment(heicFile);
        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.recompressed).toBe(true);
            expect(res.file.name).toBe('photo.jpg');
            expect(res.file.type).toBe('image/jpeg');
        }
        expect(close).toHaveBeenCalledTimes(1);
    });

    test('bounds concurrent image decode/compression work to at most 2 images while preserving order', async () => {
        expect(MAX_CONCURRENT_IMAGE_COMPRESSIONS).toBe(2);

        let inFlight = 0;
        let peakInFlight = 0;
        const pendingResolvers: Array<() => void> = [];

        globalThis.createImageBitmap = jest.fn().mockImplementation(() => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            return new Promise((resolve) => {
                pendingResolvers.push(() => {
                    resolve({
                        width: 1600,
                        height: 900,
                        close: jest.fn(() => {
                            inFlight -= 1;
                        }),
                    });
                });
            });
        });

        class MockOffscreenCanvas {
            getContext() {
                return {fillStyle: '', fillRect: jest.fn(), drawImage: jest.fn()};
            }
            async convertToBlob(opts: {type: string}) {
                return new Blob(['compressed'], {type: opts.type});
            }
        }
        (globalThis as unknown as {OffscreenCanvas: unknown}).OffscreenCanvas = MockOffscreenCanvas;

        const batchFiles1 = Array.from({length: 3}, (_, idx) =>
            makeSizedFile(`shot_a_${idx + 1}.png`, 'image/png', DEFAULT_MAX_IMAGE_BYTES + 2048),
        );
        const batchFiles2 = Array.from({length: 2}, (_, idx) =>
            makeSizedFile(`shot_b_${idx + 1}.png`, 'image/png', DEFAULT_MAX_IMAGE_BYTES + 2048),
        );

        // Fire two overlapping batches concurrently — total decodes across BOTH batches must still be capped at 2!
        const batchPromise1 = prepareFilesForAttachment(batchFiles1);
        const batchPromise2 = prepareFilesForAttachment(batchFiles2);

        // Only 2 decodes should start immediately across both overlapping batches
        await Promise.resolve();
        expect(globalThis.createImageBitmap).toHaveBeenCalledTimes(2);
        expect(peakInFlight).toBe(2);

        // Drain queued resolvers one by one and verify peak concurrency never exceeds 2
        const drainNext = async (): Promise<void> => {
            if (pendingResolvers.length === 0) {
                return;
            }
            const next = pendingResolvers.shift()!;
            next();
            await new Promise((r) => setTimeout(r, 0));
            expect(peakInFlight).toBeLessThanOrEqual(2);
            await drainNext();
        };
        await drainNext();

        const [result1, result2] = await Promise.all([batchPromise1, batchPromise2]);
        expect(peakInFlight).toBe(2);
        expect(inFlight).toBe(0);
        expect(result1.compressedCount + result2.compressedCount).toBe(5);
        expect(result1.files.map((f) => f.name)).toEqual([
            'shot_a_1.jpg',
            'shot_a_2.jpg',
            'shot_a_3.jpg',
        ]);
        expect(result2.files.map((f) => f.name)).toEqual([
            'shot_b_1.jpg',
            'shot_b_2.jpg',
        ]);
    });
});
