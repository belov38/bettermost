// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {isAgentHarnessEnabledForServer} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';

import type {
    AgentEnvironmentStatusUpdatedEventData,
    AgentRuntimeRequestEventData,
    AgentThreadUpdatedEventData,
} from '@agents/types';

export async function handleAgentThreadUpdated(
    serverUrl: string,
    msg: WebSocketMessage<AgentThreadUpdatedEventData>,
): Promise<void> {
    if (!msg.data?.thread) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }
    harnessStore.handleThreadUpdated(serverUrl, msg.data);
}

export async function handleAgentEnvironmentStatusUpdated(
    serverUrl: string,
    msg: WebSocketMessage<AgentEnvironmentStatusUpdatedEventData>,
): Promise<void> {
    if (!msg.data) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }
    harnessStore.handleEnvironmentStatusUpdated(serverUrl, msg.data);
}

export async function handleAgentRuntimeRequestEvent(
    serverUrl: string,
    msg: WebSocketMessage<AgentRuntimeRequestEventData>,
): Promise<void> {
    if (!msg.data?.request) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }
    harnessStore.upsertRuntimeRequest(serverUrl, msg.data.request);
}
