// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import AgentScreens from '@agents/constants/screens';
import {navigateToScreen} from '@screens/navigation';

export function goToAgentChat() {
    navigateToScreen(AgentScreens.AGENT_CHAT);
}

export type AgentEnvironmentTab = 'environment' | 'secrets' | 'providers' | 'threads';

let pendingOpenAgentComposer = false;
let pendingAgentEnvironmentTab: AgentEnvironmentTab | null = null;

export function consumePendingOpenAgentComposer(): boolean {
    const val = pendingOpenAgentComposer;
    pendingOpenAgentComposer = false;
    return val;
}

export function consumePendingAgentEnvironmentTab(): AgentEnvironmentTab | null {
    const val = pendingAgentEnvironmentTab;
    pendingAgentEnvironmentTab = null;
    return val;
}

export function goToAgentThreadsList(options?: {openComposer?: boolean}) {
    pendingOpenAgentComposer = Boolean(options?.openComposer);
    navigateToScreen(
        AgentScreens.AGENT_THREADS_LIST,
        options?.openComposer ? {openComposer: '1'} : undefined,
    );
}

export function goToAgentEnvironment(options?: {tab?: AgentEnvironmentTab}) {
    const tab = options && typeof options.tab === 'string' ? options.tab : undefined;
    if (tab === 'threads') {
        goToAgentThreadsList();
        return;
    }
    pendingAgentEnvironmentTab = tab ?? null;
    navigateToScreen(
        AgentScreens.AGENT_ENVIRONMENT,
        tab ? {tab} : undefined,
    );
}

export function goToAgentSchedules() {
    navigateToScreen(AgentScreens.AGENT_SCHEDULES);
}
