// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES,
    createPastedTextFile,
    getUtf8ByteLength,
    isPasteAsTextShortcut,
    nextPastedTextFileName,
    pastedTextDisposition,
} from './text_paste';

describe('components/agent_harness/composer/text_paste', () => {
    test('detects Shift+Cmd/Ctrl+V paste-as-text bypass shortcut per platform', () => {
        expect(isPasteAsTextShortcut({key: 'v', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true}, true)).toBe(true);
        expect(isPasteAsTextShortcut({key: 'V', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true}, true)).toBe(true);
        expect(isPasteAsTextShortcut({key: 'v', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true}, true)).toBe(false);
        expect(isPasteAsTextShortcut({key: 'v', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false}, true)).toBe(false);
        expect(isPasteAsTextShortcut({key: 'v', metaKey: true, ctrlKey: false, altKey: true, shiftKey: true}, true)).toBe(false);

        expect(isPasteAsTextShortcut({key: 'v', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true}, false)).toBe(true);
        expect(isPasteAsTextShortcut({key: 'v', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true}, false)).toBe(false);
    });

    test('folds text at or above 32 KiB UTF-8 into attachment unless bypassed or attachments disabled', () => {
        const belowThreshold = 'a'.repeat(PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES - 1);
        const atThreshold = 'a'.repeat(PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES);

        expect(pastedTextDisposition({text: '', canAttach: true})).toBe('inline');
        expect(pastedTextDisposition({text: belowThreshold, canAttach: true})).toBe('inline');
        expect(pastedTextDisposition({text: atThreshold, canAttach: true})).toBe('attachment');
        expect(pastedTextDisposition({text: atThreshold, canAttach: false})).toBe('inline');
        expect(pastedTextDisposition({text: atThreshold, canAttach: true, bypassAutoAttachment: true})).toBe('inline');
        expect(pastedTextDisposition({text: 'short', canAttach: true, wouldExceedInputLimit: true})).toBe('attachment');
    });

    test('measures UTF-8 byte length accurately for multi-byte Unicode text', () => {
        // Each emoji is 4 UTF-8 bytes (2 UTF-16 code units), so 8192 emojis = 32768 UTF-8 bytes
        const emojiText = '😀'.repeat(8192);
        expect(emojiText.length).toBe(16384);
        expect(getUtf8ByteLength(emojiText)).toBe(PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES);
        expect(pastedTextDisposition({text: emojiText, canAttach: true})).toBe('attachment');
    });

    test('generates deduplicated sequential file names case-insensitively', () => {
        expect(nextPastedTextFileName([])).toBe('pasted-text.txt');
        expect(nextPastedTextFileName(['notes.md'])).toBe('pasted-text.txt');
        expect(nextPastedTextFileName(['pasted-text.txt'])).toBe('pasted-text-2.txt');
        expect(nextPastedTextFileName(['PASTED-TEXT.TXT', 'pasted-text-2.txt'])).toBe('pasted-text-3.txt');
        expect(nextPastedTextFileName(['pasted-text.txt', 'pasted-text-3.txt'])).toBe('pasted-text-2.txt');
    });

    test('creates a text/plain File with deduplicated name and exact content', async () => {
        const file = createPastedTextFile('hello world', ['pasted-text.txt']);
        expect(file.name).toBe('pasted-text-2.txt');
        expect(file.type).toBe('text/plain');
        expect(file.size).toBe(11);
    });
});
