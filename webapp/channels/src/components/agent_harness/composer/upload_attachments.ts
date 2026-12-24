// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useCallback, useSyncExternalStore} from 'react';

import {Client4} from 'mattermost-redux/client';

import {generateId} from 'utils/utils';

import type {AgentComposerAttachment} from './agent_composer';

// An upload can finish after the user has left a chat and reopened it. A
// subscription keeps the new composer in sync with work started by the old one.
// Do not put file data or server IDs in persistent browser storage.
const empty: AgentComposerAttachment[] = [];
const drafts = new Map<string, AgentComposerAttachment[]>();
const subscribers = new Set<() => void>();

function subscribe(listener: () => void) {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
}

export function getDraftAttachments(key: string) {
    return drafts.get(key) || empty;
}

export function useDraftAttachments(key: string) {
    const snapshot = useCallback(() => getDraftAttachments(key), [key]);
    return useSyncExternalStore(subscribe, snapshot);
}

export function updateDraftAttachments(key: string, update: (files: AgentComposerAttachment[]) => AgentComposerAttachment[]) {
    if (!key) {
        return;
    }
    const next = update(getDraftAttachments(key));
    if (next.length) {
        drafts.set(key, next);
    } else {
        drafts.delete(key);
    }
    subscribers.forEach((listener) => listener());
}

// Uploads the file of an attachment that is already in the draft, unless it was removed meanwhile.
export async function uploadDraftAttachment(key: string, id: string, file: File, channelId: string, failure: string) {
    if (!getDraftAttachments(key).some((item) => item.id === id)) {
        return;
    }

    let fileId: string | undefined;
    if (channelId) {
        const data = new FormData();
        data.append('channel_id', channelId);
        data.append('files', file);
        const uploaded = await Client4.uploadFile(data).catch(() => undefined);
        fileId = uploaded?.file_infos?.[0]?.id;
    }
    const result = fileId ? {fileId} : {error: failure};
    updateDraftAttachments(key, (prev) => prev.map((item) => (
        item.id === id ? {...item, uploading: false, ...result} : item
    )));
}

export async function uploadAttachments(key: string, files: File[], resolveChannel: () => Promise<string>, failure: string) {
    if (!key || !files.length) {
        return;
    }
    const batch = files.map((file) => ({id: generateId(), name: file.name, size: file.size, uploading: true}));

    // Register the entire selection before any awaits, including opening the
    // private channel needed to upload files with the first message.
    updateDraftAttachments(key, (prev) => [...prev, ...batch]);
    const channelId = await resolveChannel().catch(() => '');
    await Promise.all(batch.map(({id}, index) => uploadDraftAttachment(key, id, files[index], channelId, failure)));
}
