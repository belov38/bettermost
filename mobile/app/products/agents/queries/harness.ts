// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {combineLatest, type Observable} from 'rxjs';
import {distinctUntilChanged, map} from 'rxjs/operators';

import {General} from '@constants';
import DatabaseManager from '@database/manager';
import {getConfigValue, observeConfigBooleanValue, observeConfigValue} from '@queries/servers/system';
import {getCurrentUser, observeCurrentUser, queryUsersByUsername} from '@queries/servers/user';

import type {Database} from '@nozbe/watermelondb';
import type ChannelModel from '@typings/database/models/servers/channel';

export const AGENT_HARNESS_USER_ACCESS_PROP_KEY = 'agent_harness_access';
export const SYSTEM_AGENT_BOT_USERNAME = 'bettermost-agent';

export type AgentHarnessAccessMode = 'all' | 'allowlist';
export type AgentHarnessUserAccessOverride = 'inherit' | 'enabled' | 'disabled';

export function normalizeAgentHarnessAccessMode(raw?: string | null): AgentHarnessAccessMode {
    return (raw || '').trim().toLowerCase() === 'allowlist' ? 'allowlist' : 'all';
}

export function getUserAgentHarnessAccessOverride(props?: Record<string, unknown> | null): AgentHarnessUserAccessOverride {
    const raw = props?.[AGENT_HARNESS_USER_ACCESS_PROP_KEY];
    if (typeof raw !== 'string') {
        return 'inherit';
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'enabled' || normalized === 'disabled') {
        return normalized;
    }
    return 'inherit';
}

export function resolveAgentHarnessAccess(
    serverEnabled: boolean,
    accessMode: AgentHarnessAccessMode,
    override: AgentHarnessUserAccessOverride,
): boolean {
    if (!serverEnabled) {
        return false;
    }
    if (override === 'enabled') {
        return true;
    }
    if (override === 'disabled') {
        return false;
    }
    return accessMode !== 'allowlist';
}

export function observeIsAgentHarnessServerEnabled(database: Database): Observable<boolean> {
    return observeConfigBooleanValue(database, 'EnableAgentHarness', false);
}

export function observeIsAgentHarnessEnabled(database: Database): Observable<boolean> {
    return combineLatest([
        observeConfigBooleanValue(database, 'EnableAgentHarness', false),
        observeConfigValue(database, 'AgentHarnessAccessMode'),
        observeCurrentUser(database),
    ]).pipe(
        map(([serverEnabled, accessModeRaw, currentUser]) => {
            if (!serverEnabled) {
                return false;
            }
            if (currentUser?.isBot || (currentUser?.deleteAt ?? 0) !== 0) {
                return false;
            }
            return resolveAgentHarnessAccess(
                true,
                normalizeAgentHarnessAccessMode(accessModeRaw),
                getUserAgentHarnessAccessOverride(currentUser?.props as Record<string, unknown> | null | undefined),
            );
        }),
        distinctUntilChanged(),
    );
}

export async function fetchIsAgentHarnessEnabled(database: Database): Promise<boolean> {
    const [enabledVal, accessModeVal, currentUser] = await Promise.all([
        getConfigValue(database, 'EnableAgentHarness'),
        getConfigValue(database, 'AgentHarnessAccessMode'),
        getCurrentUser(database),
    ]);
    if (enabledVal !== 'true') {
        return false;
    }
    if (currentUser?.isBot || (currentUser?.deleteAt ?? 0) !== 0) {
        return false;
    }
    return resolveAgentHarnessAccess(
        true,
        normalizeAgentHarnessAccessMode(accessModeVal),
        getUserAgentHarnessAccessOverride(currentUser?.props as Record<string, unknown> | null | undefined),
    );
}

export function observeSystemAgentBotUserId(database: Database): Observable<string> {
    return queryUsersByUsername(database, [SYSTEM_AGENT_BOT_USERNAME]).
        observeWithColumns(['username', 'is_bot']).
        pipe(
            map((users) => {
                const bot = users.find((u) => u.isBot && u.username === SYSTEM_AGENT_BOT_USERNAME) ||
                    users.find((u) => u.username === SYSTEM_AGENT_BOT_USERNAME);
                return bot?.id ?? '';
            }),
            distinctUntilChanged(),
        );
}

export function isHiddenAgentDmChannel(
    channel: Pick<ChannelModel, 'type' | 'name' | 'displayName'>,
    currentUserId: string,
    agentBotUserId: string,
    isHarnessEnabled: boolean,
): boolean {
    if (!isHarnessEnabled || channel.type !== General.DM_CHANNEL) {
        return false;
    }
    if (agentBotUserId) {
        if (currentUserId && (
            channel.name === `${currentUserId}__${agentBotUserId}` ||
            channel.name === `${agentBotUserId}__${currentUserId}`
        )) {
            return true;
        }
        const parts = (channel.name || '').split('__');
        if (parts.length === 2 && parts.includes(agentBotUserId)) {
            return true;
        }
    }
    return (channel.displayName || '').trim().toLowerCase() === SYSTEM_AGENT_BOT_USERNAME;
}

export async function isAgentHarnessEnabledForServer(serverUrl: string): Promise<boolean> {
    try {
        const database = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (!database) {
            return false;
        }
        return await fetchIsAgentHarnessEnabled(database);
    } catch {
        return false;
    }
}
