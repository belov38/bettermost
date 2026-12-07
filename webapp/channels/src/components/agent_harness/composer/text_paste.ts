// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

export const PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES = 32 * 1024;

export type PastedTextDisposition = 'attachment' | 'inline';

const cachedTextEncoder = typeof TextEncoder === 'undefined' ? null : new TextEncoder();

export function getUtf8ByteLength(text: string): number {
    if (!text) {
        return 0;
    }
    if (cachedTextEncoder) {
        return cachedTextEncoder.encode(text).byteLength;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

export function isMacPlatform(): boolean {
    if (typeof navigator === 'undefined') {
        return false;
    }
    const platform = navigator.platform || navigator.userAgent || '';
    return (/mac|iphone|ipad|ipod/i).test(platform);
}

/**
 * Matches Shift+Cmd+V on macOS or Shift+Ctrl+V on Windows/Linux, which lets
 * users explicitly bypass auto-folding large clipboard text into a file.
 */
export function isPasteAsTextShortcut(
    event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
    macPlatform: boolean,
): boolean {
    return (
        event.key.toLowerCase() === 'v' &&
        event.shiftKey &&
        !event.altKey &&
        (macPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
    );
}

/**
 * Large clipboard text (>= 32 KiB UTF-8) is folded into a .txt attachment so
 * the composer stays responsive and readable, unless Shift bypass is active.
 */
export function pastedTextDisposition(input: {
    readonly text: string;
    readonly canAttach: boolean;
    readonly bypassAutoAttachment?: boolean;
    readonly wouldExceedInputLimit?: boolean;
    readonly thresholdBytes?: number;
}): PastedTextDisposition {
    if (input.bypassAutoAttachment || !input.canAttach || input.text.length === 0) {
        return 'inline';
    }
    const threshold = input.thresholdBytes ?? PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES;
    if (input.wouldExceedInputLimit || input.text.length >= threshold) {
        return 'attachment';
    }
    return getUtf8ByteLength(input.text) >= threshold ? 'attachment' : 'inline';
}

/** Stable, human-readable names when a draft contains several folded pastes. */
export function nextPastedTextFileName(existingNames: readonly string[]): string {
    const names = new Set(existingNames.map((name) => name.toLowerCase()));
    if (!names.has('pasted-text.txt')) {
        return 'pasted-text.txt';
    }
    for (let sequence = 2; ; sequence += 1) {
        const candidate = `pasted-text-${sequence}.txt`;
        if (!names.has(candidate)) {
            return candidate;
        }
    }
}

export function createPastedTextFile(
    text: string,
    existingNames: readonly string[] = [],
): File {
    const fileName = nextPastedTextFileName(existingNames);
    return new File([text], fileName, {type: 'text/plain'});
}
