// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import AgentScreens from '@agents/constants/screens';
import {navigateToScreen} from '@screens/navigation';

export function goToAgentChat() {
    navigateToScreen(AgentScreens.AGENT_CHAT);
}

let pendingOpenAgentComposer = false;

export function consumePendingOpenAgentComposer(): boolean {
    const val = pendingOpenAgentComposer;
    pendingOpenAgentComposer = false;
    return val;
}

export function goToAgentThreadsList(options?: {openComposer?: boolean}) {
    pendingOpenAgentComposer = Boolean(options?.openComposer);
    navigateToScreen(
        AgentScreens.AGENT_THREADS_LIST,
        options?.openComposer ? {openComposer: '1'} : undefined,
    );
}

export function goToAgentEnvironment() {
    navigateToScreen(AgentScreens.AGENT_ENVIRONMENT);
}

export function goToAgentSchedules() {
    navigateToScreen(AgentScreens.AGENT_SCHEDULES);
}
