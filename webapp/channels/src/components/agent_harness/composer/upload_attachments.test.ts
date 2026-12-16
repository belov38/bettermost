// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, renderHook} from '@testing-library/react';

import {Client4} from 'mattermost-redux/client';

import {getDraftAttachments, updateDraftAttachments, uploadAttachments, useDraftAttachments} from './upload_attachments';

describe('agent task attachment uploads', () => {
    const key = 'test-draft';
    const files = [new File(['One'], 'One.csv'), new File(['Two'], 'Two.csv')];
    afterEach(() => {
        updateDraftAttachments(key, () => []);
        jest.restoreAllMocks();
    });

    test('immediately blocks sending during channel setup and preserves removals and partial failures', async () => {
        const upload = jest.spyOn(Client4, 'uploadFile').mockRejectedValue(new Error('Cannot attach'));
        let connect!: (id: string) => void;
        const pending = new Promise<string>((resolve) => {
            connect = resolve;
        });
        const done = uploadAttachments(key, files, () => pending, 'Upload failed');
        expect(getDraftAttachments(key).map((file) => file.uploading)).toEqual([true, true]);
        updateDraftAttachments(key, (prev) => prev.slice(1));
        expect(getDraftAttachments('another-account')).toHaveLength(0);
        connect('private');
        await done;

        expect(upload).toHaveBeenCalledTimes(1);
        expect(upload.mock.calls[0][0].get('channel_id')).toBe('private');
        expect(getDraftAttachments(key)).toEqual([expect.objectContaining({name: 'Two.csv', error: 'Upload failed', uploading: false})]);
    });

    test('notifies the reopened chat when a pending upload finishes', async () => {
        jest.spyOn(Client4, 'uploadFile').mockResolvedValue({file_infos: [{id: 'result'}]} as any);
        const first = renderHook(() => useDraftAttachments(key));
        let done!: Promise<void>;
        act(() => {
            done = uploadAttachments(key, files.slice(0, 1), async () => 'private', 'Failed');
        });
        first.unmount();
        const reopened = renderHook(() => useDraftAttachments(key));
        expect(reopened.result.current[0].uploading).toBe(true);
        await act(async () => done);
        expect(reopened.result.current[0].fileId).toBe('result');
        reopened.unmount();
    });

    test('marks the whole selection as failed when the channel cannot be opened', async () => {
        const upload = jest.spyOn(Client4, 'uploadFile');
        await uploadAttachments(key, files, async () => '', 'No access');
        expect(upload).not.toHaveBeenCalled();
        expect(getDraftAttachments(key).map((file) => file.error)).toEqual(['No access', 'No access']);
    });

    test('keeps a successful upload separate from a failed one', async () => {
        jest.spyOn(Client4, 'uploadFile').
            mockResolvedValueOnce({file_infos: [{id: 'result'}]} as any).
            mockResolvedValueOnce({file_infos: []} as any);
        await uploadAttachments(key, files, async () => 'private', 'Failed');
        expect(getDraftAttachments(key)[0]).toMatchObject({name: 'One.csv', fileId: 'result', uploading: false});
        expect(getDraftAttachments(key)[1]).toMatchObject({name: 'Two.csv', error: 'Failed', uploading: false});
    });
});
