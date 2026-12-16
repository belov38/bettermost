// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/** Default upload target for composer image attachments (4 MiB). */
export const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Longest edge retained when re-encoding oversized screenshots/photos. */
export const MAX_IMAGE_DIMENSION = 2048;

/**
 * Safety ceiling on source image files before decoding into a bitmap so a
 * massive file cannot exhaust browser tab memory.
 */
export const MAX_COMPRESSIBLE_SOURCE_BYTES = 50 * 1024 * 1024;

/** Maximum number of images decoded/compressed concurrently in a batch. */
export const MAX_CONCURRENT_IMAGE_COMPRESSIONS = 2;

const QUALITY_STEPS = [0.92, 0.85, 0.78, 0.68, 0.56] as const;
const FALLBACK_SCALE_STEPS = [0.75, 0.55, 0.4] as const;

const HEIC_IMAGE_MIME_TYPE = /^image\/hei(?:c|f)$/i;
const HEIC_IMAGE_EXTENSION = /\.(?:heic|heif)$/i;
const RASTER_IMAGE_MIME_TYPE = /^image\/(?!svg\+xml$|gif$)/i;

export type ImageSize = {
    width: number;
    height: number;
};

export type ImageCompressionFailureReason = 'too-large' | 'unreadable' | 'unsupported-heic';

export type CompressImageFileResult = {
    ok: true;
    file: File;
    recompressed: boolean;
    imageSize?: ImageSize;
} | {
    ok: false;
    reason: ImageCompressionFailureReason;
    warning: string;
};

export type PreparedAttachmentFiles = {
    files: File[];
    warnings: Array<{name: string; reason: ImageCompressionFailureReason}>;
    compressedCount: number;
};

/** Finder and some browsers omit the MIME type when dragging HEIC/HEIF photos. */
export function isHeicImageFile(file: Pick<File, 'name' | 'type'>): boolean {
    if (HEIC_IMAGE_MIME_TYPE.test(file.type)) {
        return true;
    }
    return (
        (file.type === '' || file.type.toLowerCase() === 'application/octet-stream') &&
        HEIC_IMAGE_EXTENSION.test(file.name)
    );
}

/**
 * Returns true for raster image attachments that can be downscaled/re-encoded
 * via canvas (excluding vector SVGs and animated GIFs).
 */
export function isCompressibleImageFile(file: Pick<File, 'name' | 'type'>): boolean {
    if (isHeicImageFile(file)) {
        return true;
    }
    return RASTER_IMAGE_MIME_TYPE.test(file.type);
}

export function replaceExtensionForMimeType(name: string, mimeType: string): string {
    const extension = mimeType === 'image/webp' ? '.webp' : '.jpg';
    const trimmed = name || 'image';
    const dotIndex = trimmed.lastIndexOf('.');
    const base = dotIndex > 0 ? trimmed.slice(0, dotIndex) : trimmed;
    return `${base}${extension}`;
}

function canRecompress(): boolean {
    return (
        typeof createImageBitmap === 'function' &&
        (typeof OffscreenCanvas === 'function' || typeof document !== 'undefined')
    );
}

type Canvas2D = {
    canvas: OffscreenCanvas | HTMLCanvasElement;
    context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
};

function createCanvas(width: number, height: number): Canvas2D | null {
    if (typeof OffscreenCanvas === 'function') {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');
        if (context) {
            return {canvas, context};
        }
    }
    if (typeof document === 'undefined') {
        return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
        return null;
    }
    return {canvas, context};
}

async function encodeCanvas(
    canvas: OffscreenCanvas | HTMLCanvasElement,
    quality: number,
    mimeType: string,
): Promise<Blob | null> {
    let blob: Blob | null = null;
    if (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) {
        blob = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob(resolve, mimeType, quality);
        });
    } else if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
        blob = await canvas.convertToBlob({type: mimeType, quality});
    }
    if (!blob) {
        return null;
    }
    return blob.type && blob.type !== mimeType ? null : blob;
}

async function encodeBitmapAtDimension(
    bitmap: ImageBitmap,
    maxDimension: number,
    maxBytes: number,
    mimeType: 'image/jpeg' | 'image/webp',
): Promise<{blob: Blob; imageSize: ImageSize} | null> {
    const longestEdge = Math.max(bitmap.width, bitmap.height);
    if (longestEdge <= 0) {
        return null;
    }
    const scale = Math.min(1, maxDimension / longestEdge);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const surface = createCanvas(width, height);
    if (!surface) {
        return null;
    }

    if (mimeType === 'image/jpeg') {
        surface.context.fillStyle = '#ffffff';
        surface.context.fillRect(0, 0, width, height);
    }
    surface.context.drawImage(bitmap, 0, 0, width, height);

    const tryQualityIndex = async (index: number): Promise<{blob: Blob; imageSize: ImageSize} | null> => {
        if (index >= QUALITY_STEPS.length) {
            return null;
        }
        const encoded = await encodeCanvas(surface.canvas, QUALITY_STEPS[index], mimeType);
        if (!encoded) {
            return null;
        }
        if (encoded.size <= maxBytes) {
            return {blob: encoded, imageSize: {width, height}};
        }
        return tryQualityIndex(index + 1);
    };

    return tryQualityIndex(0);
}

async function reencodeBitmapToLimit(
    file: File,
    maxBytes: number,
    mimeType: 'image/jpeg' | 'image/webp',
    isHeic: boolean,
): Promise<CompressImageFileResult> {
    if (!canRecompress()) {
        if (isHeic) {
            return {
                ok: false,
                reason: 'unsupported-heic',
                warning: `${file.name || 'Image'} is a HEIC/HEIF image that this browser cannot convert. Please convert it to JPG or PNG and try again.`,
            };
        }
        return {
            ok: false,
            reason: 'too-large',
            warning: `${file.name || 'Image'} exceeds the 4 MB image size limit and could not be compressed in this browser.`,
        };
    }

    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(file);
    } catch {
        if (isHeic) {
            return {
                ok: false,
                reason: 'unsupported-heic',
                warning: `${file.name || 'Image'} is a HEIC/HEIF image that this browser cannot decode natively. Please convert it to JPG or PNG and try again.`,
            };
        }
        return {
            ok: false,
            reason: 'unreadable',
            warning: `${file.name || 'Image'} could not be read as an image.`,
        };
    }

    try {
        const baseDimension = Math.min(MAX_IMAGE_DIMENSION, Math.max(bitmap.width, bitmap.height));
        const scaleSteps = [1, ...FALLBACK_SCALE_STEPS];

        const tryScaleIndex = async (index: number, lastFailed: boolean): Promise<CompressImageFileResult> => {
            if (index >= scaleSteps.length) {
                if (lastFailed) {
                    return {
                        ok: false,
                        reason: 'unreadable',
                        warning: `${file.name || 'Image'} could not be compressed.`,
                    };
                }
                return {
                    ok: false,
                    reason: 'too-large',
                    warning: `${file.name || 'Image'} is still larger than the upload limit after compression.`,
                };
            }
            const targetDimension = Math.max(1, Math.round(baseDimension * scaleSteps[index]));
            try {
                const encoded = await encodeBitmapAtDimension(bitmap, targetDimension, maxBytes, mimeType);
                if (encoded) {
                    const nextName = replaceExtensionForMimeType(file.name || 'image', mimeType);
                    const nextFile = new File([encoded.blob], nextName, {
                        type: mimeType,
                        lastModified: file.lastModified,
                    });
                    return {
                        ok: true,
                        file: nextFile,
                        recompressed: true,
                        imageSize: encoded.imageSize,
                    };
                }
                return tryScaleIndex(index + 1, false);
            } catch {
                return tryScaleIndex(index + 1, true);
            }
        };

        return await tryScaleIndex(0, false);
    } finally {
        if (typeof bitmap.close === 'function') {
            bitmap.close();
        }
    }
}

/**
 * Compresses oversized raster images (> maxBytes, default 4 MiB) using a canvas
 * downscale + JPEG quality ladder. Images already within budget pass through
 * untouched. HEIC/HEIF images are decoded natively when supported by the browser
 * and converted to JPEG, or return a clear conversion warning when unsupported.
 */
export async function prepareImageForAttachment(
    file: File,
    maxBytes: number = DEFAULT_MAX_IMAGE_BYTES,
    options?: {preferredMimeType?: 'image/jpeg' | 'image/webp'},
): Promise<CompressImageFileResult> {
    const heic = isHeicImageFile(file);
    if (!heic && !isCompressibleImageFile(file)) {
        return {ok: true, file, recompressed: false};
    }

    if (!heic && file.size <= maxBytes) {
        return {ok: true, file, recompressed: false};
    }

    if (file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) {
        return {
            ok: false,
            reason: 'too-large',
            warning: `${file.name || 'Image'} is too large to compress in the browser (over 50 MB).`,
        };
    }

    const mimeType = options?.preferredMimeType ?? 'image/jpeg';
    return reencodeBitmapToLimit(file, maxBytes, mimeType, heic);
}

let globalActiveImageDecodes = 0;
const globalImageDecodeWaiters: Array<{cap: number; resolve: () => void}> = [];

function acquireGlobalImageDecodeSlot(cap: number): Promise<void> {
    if (globalActiveImageDecodes < cap) {
        globalActiveImageDecodes += 1;
        return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
        globalImageDecodeWaiters.push({cap, resolve});
    });
}

function releaseGlobalImageDecodeSlot(): void {
    globalActiveImageDecodes = Math.max(0, globalActiveImageDecodes - 1);
    const nextIndex = globalImageDecodeWaiters.findIndex((waiter) => globalActiveImageDecodes < waiter.cap);
    if (nextIndex !== -1) {
        const [next] = globalImageDecodeWaiters.splice(nextIndex, 1);
        globalActiveImageDecodes += 1;
        next.resolve();
    }
}

async function withGlobalImageDecodeSlot<T>(limit: number, fn: () => Promise<T>): Promise<T> {
    const cap = Math.max(1, limit);
    await acquireGlobalImageDecodeSlot(cap);
    try {
        return await fn();
    } finally {
        releaseGlobalImageDecodeSlot();
    }
}

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    if (items.length === 0) {
        return [];
    }
    const results = new Array<R>(items.length);
    const workerCount = Math.max(1, Math.min(concurrency, items.length));
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
        if (nextIndex >= items.length) {
            return;
        }
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await withGlobalImageDecodeSlot(
            concurrency,
            () => worker(items[currentIndex], currentIndex),
        );
        await runWorker();
    };

    await Promise.all(Array.from({length: workerCount}, () => runWorker()));
    return results;
}

/**
 * Runs a batch of selected/dropped/pasted files through `prepareImageForAttachment`,
 * bounding concurrent image decodes/compressions, leaving non-image files untouched,
 * and collecting any user-facing warnings.
 */
export async function prepareFilesForAttachment(
    files: readonly File[],
    maxBytes: number = DEFAULT_MAX_IMAGE_BYTES,
    maxConcurrency: number = MAX_CONCURRENT_IMAGE_COMPRESSIONS,
): Promise<PreparedAttachmentFiles> {
    const ready: File[] = [];
    const warnings: PreparedAttachmentFiles['warnings'] = [];
    let compressedCount = 0;

    const results = await mapWithConcurrency(
        files,
        maxConcurrency,
        (file) => prepareImageForAttachment(file, maxBytes),
    );
    for (const [index, result] of results.entries()) {
        if (result.ok) {
            ready.push(result.file);
            if (result.recompressed) {
                compressedCount += 1;
            }
        } else {
            warnings.push({name: files[index].name, reason: result.reason});
        }
    }

    return {files: ready, warnings, compressedCount};
}
