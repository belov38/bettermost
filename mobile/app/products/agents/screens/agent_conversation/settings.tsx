// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';

import {getAgentAccess} from '@agents/access_mode';
import {fetchHarnessProviders, lookupHarnessThread, updateHarnessThread} from '@agents/actions/remote/harness';
import ChatOptions, {type ChatOptionsValue} from '@agents/components/chat_options';
import {isProviderEligible} from '@agents/provider_eligibility';
import harnessStore, {isTerminalRun, useHarnessState} from '@agents/store/harness_store';
import {getThreadActivity} from '@agents/thread_activity';
import {useServerUrl} from '@context/server';

import type {AgentProviderInstance, AgentThread, AgentThreadDetail, AgentThreadPatch} from '@agents/types';

const messages = defineMessages({
    checking: {id: 'agents.chat_options.checking', defaultMessage: 'Checking this chat…'},
    unavailable: {id: 'agents.chat_options.unavailable', defaultMessage: 'Couldn’t check the current chat settings. Check your connection and try again.'},
    active: {id: 'agents.chat_options.active', defaultMessage: 'You can change these settings when the current task finishes or is stopped.'},
    archived: {id: 'agents.chat_options.archived', defaultMessage: 'Restore this chat before changing its settings.'},
    changed: {id: 'agents.chat_options.changed', defaultMessage: 'This chat has changed. Check the latest settings before saving.'},
    failed: {id: 'agents.chat_options.failed', defaultMessage: 'Couldn’t save your changes. Try again.'},
});

type Props = {
    thread: AgentThread;
    onCancel: () => void;
};

type Identity = Pick<AgentThread, 'id' | 'owner_user_id' | 'root_post_id' | 'channel_id'>;

type Lock = 'checking' | 'unavailable' | 'active' | 'archived' | 'changed';

export function getThreadProvider(thread: AgentThread, providers: AgentProviderInstance[]) {
    if (thread.provider_instance_id) {
        return providers.find((provider) => provider.id === thread.provider_instance_id);
    }
    const matches = providers.filter((provider) => provider.driver_kind === thread.driver_kind);
    return matches.length === 1 ? matches[0] : undefined;
}

function checkThread(detail: AgentThreadDetail | undefined, thread: Identity): Lock | undefined {
    const latest = detail?.thread;
    if (!detail || !latest || latest.id !== thread.id || latest.owner_user_id !== thread.owner_user_id ||
        latest.root_post_id !== thread.root_post_id || latest.channel_id !== thread.channel_id || latest.delete_at) {
        return 'unavailable';
    }
    if (latest.archived_at) {
        return 'archived';
    }
    if (detail.runs?.some((run) => !isTerminalRun(run.status)) || detail.pending_requests?.some((request) => request.status === 'pending')) {
        return 'active';
    }
    return undefined;
}

function sameSettings(a: AgentThread, b: AgentThread) {
    return a.runtime_mode === b.runtime_mode && a.title === b.title && a.driver_kind === b.driver_kind &&
        a.provider_instance_id === b.provider_instance_id;
}

// Read the saved mode, including inherited and legacy values. A title edit must
// not write any permissions, provider, model or immutable workspace fields.
export default function ConversationSettings({thread, onCancel}: Props) {
    const intl = useIntl();
    const serverUrl = useServerUrl();
    const {providers, runDetailsByRunId, runtimeRequestsById} = useHarnessState(serverUrl);
    const [original, setOriginal] = useState(thread);
    const [lock, setLock] = useState<Lock | undefined>('checking');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();
    const version = useRef(0);
    const provider = getThreadProvider(original, providers);
    const activity = useMemo(() => getThreadActivity(runDetailsByRunId, runtimeRequestsById).get(thread.id), [runDetailsByRunId, runtimeRequestsById, thread.id]);
    const identity = useMemo(() => ({
        id: thread.id,
        owner_user_id: thread.owner_user_id,
        root_post_id: thread.root_post_id,
        channel_id: thread.channel_id,
    }), [thread.id, thread.owner_user_id, thread.root_post_id, thread.channel_id]);
    const readOnly = lock || (activity && !isTerminalRun(activity) ? 'active' : undefined);

    const refresh = useCallback(async () => {
        const current = harnessStore.captureSession(serverUrl);
        const id = ++version.current;
        setLock('checking');
        setError(undefined);
        const beforeRefresh = harnessStore.getState(serverUrl).threadsById;
        const [detail, inventory] = await Promise.all([
            lookupHarnessThread(serverUrl, identity.id),
            fetchHarnessProviders(serverUrl),
        ]);
        if (!current() || id !== version.current) {
            return;
        }
        const blocked = checkThread(detail, identity);
        if (detail && blocked !== 'unavailable') {
            setOriginal(detail.thread);
            harnessStore.setThreads(serverUrl, [detail.thread], beforeRefresh);

            // Reconnects can miss a completion event. Keep the cached steps,
            // but do not leave this chat locked after a verified completion.
            for (const run of detail.runs ?? []) {
                const cached = harnessStore.getState(serverUrl).runDetailsByRunId[run.id];
                if (cached && run.agent_thread_id === identity.id && cached.run.agent_thread_id === identity.id &&
                    isTerminalRun(run.status) && !isTerminalRun(cached.run.status)) {
                    harnessStore.setRunDetail(serverUrl, {...cached, run});
                }
            }
        }
        setLock(blocked || (inventory.error ? 'unavailable' : undefined));
    }, [identity, serverUrl]);

    useEffect(() => {
        refresh();
        return () => {
            version.current += 1;
        };
    }, [refresh]);

    const save = async ({title, runtimeMode}: ChatOptionsValue) => {
        if (readOnly || saving) {
            return;
        }
        const patch: AgentThreadPatch = {};
        if (title && title !== original.title?.trim()) {
            patch.title = title;
        }
        if (runtimeMode && runtimeMode !== original.runtime_mode) {
            const allowed = getAgentAccess(provider, runtimeMode).modes.find((mode) => mode === runtimeMode);
            if (!isProviderEligible(provider) || !allowed) {
                setLock('changed');
                return;
            }
            patch.runtime_mode = allowed;
        }
        if (!Object.keys(patch).length) {
            onCancel();
            return;
        }

        // A task or a decision on another device may have changed the chat
        // while the settings sheet was open. Recheck before sending the patch.
        const current = harnessStore.captureSession(serverUrl);
        const id = ++version.current;
        setSaving(true);
        setError(undefined);
        const latest = await lookupHarnessThread(serverUrl, original.id);
        if (!current() || id !== version.current) {
            return;
        }
        const blocked = checkThread(latest, original);
        if (blocked || !latest || !sameSettings(latest.thread, original)) {
            setLock(blocked || 'changed');
            setSaving(false);
            return;
        }
        const result = await updateHarnessThread(serverUrl, original.id, patch);
        if (!current() || id !== version.current) {
            return;
        }
        setSaving(false);
        if (result.error || !result.data) {
            setError(intl.formatMessage(messages.failed));
            return;
        }
        if (result.data.id !== original.id || (patch.runtime_mode && patch.runtime_mode !== result.data.runtime_mode) ||
            (patch.title && patch.title !== result.data.title)) {
            setLock('changed');
            return;
        }
        onCancel();
    };

    return (
        <ChatOptions
            key={JSON.stringify([original.id, original.runtime_mode, original.provider_instance_id, original.title])}
            existing={true}
            provider={isProviderEligible(provider) ? provider : undefined}
            value={{runtimeMode: original.runtime_mode, title: original.title}}
            onCancel={onCancel}
            onSave={save}
            saving={saving}
            error={error}
            lockedReason={readOnly ? intl.formatMessage(messages[readOnly]) : undefined}
            onRetry={readOnly && readOnly !== 'checking' && readOnly !== 'archived' && !saving ? refresh : undefined}
        />
    );
}
