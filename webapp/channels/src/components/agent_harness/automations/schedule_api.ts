// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentDriverKind,
    AgentRun,
    AgentRuntimeMode,
} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

/**
 * Matches `model.AgentSchedule` in `server/public/model/agent_harness.go`.
 * Strictly time-based schedules (no webhooks).
 */
export type AgentSchedule = {
    id: string;
    user_id: string;
    bot_user_id: string;
    channel_id?: string;
    title: string;
    prompt: string;
    cron_expr?: string;
    interval_seconds?: number;
    next_run_at: number;
    last_run_at: number;
    last_run_id?: string;
    last_error?: string;
    driver?: AgentDriverKind;
    model?: string;
    cwd?: string;
    runtime_mode?: AgentRuntimeMode;
    enabled: boolean;
    create_at: number;
    update_at: number;
    delete_at: number;
};

export type CreateAgentScheduleInput = {
    channel_id?: string;
    title?: string;
    prompt: string;
    cron_expr?: string;
    interval_seconds?: number;
    driver?: AgentDriverKind;
    model?: string;
    cwd?: '';
    runtime_mode?: AgentRuntimeMode;
    enabled?: boolean;
};

export type UpdateAgentScheduleInput = {
    channel_id?: string;
    title?: string;
    prompt?: string;
    cron_expr?: string;
    interval_seconds?: number;
    driver?: AgentDriverKind;
    model?: string;
    cwd?: '';
    runtime_mode?: AgentRuntimeMode;
    enabled?: boolean;
};

export class ScheduleApiError extends Error {
    statusCode: number;
    serverErrorId?: string;

    constructor(message: string, statusCode: number, serverErrorId?: string) {
        super(message);
        this.name = 'ScheduleApiError';
        this.statusCode = statusCode;
        this.serverErrorId = serverErrorId;
    }
}

function getSchedulesBaseUrl(): string {
    try {
        const base = Client4.getBaseRoute();
        if (base) {
            return `${base}/harness/schedules`;
        }
    } catch {
        // Fallback when Client4 is uninitialized in isolated unit tests.
    }
    return '/api/v4/harness/schedules';
}

function getCSRFTokenFromCookie(): string {
    if (typeof document === 'undefined' || typeof document.cookie !== 'string') {
        return '';
    }
    const cookies = document.cookie.split(';');
    for (const raw of cookies) {
        const cookie = raw.trim();
        if (cookie.startsWith('MMCSRF=')) {
            return cookie.slice('MMCSRF='.length);
        }
    }
    return '';
}

async function extractErrorMessage(response: Response): Promise<{message: string; id?: string}> {
    const fallback = response.statusText || `Request failed (${response.status})`;
    try {
        const text = await response.text();
        if (!text) {
            return {message: fallback};
        }
        try {
            const parsed = JSON.parse(text) as {message?: string; detailed_error?: string; id?: string};
            const msg = parsed.message || parsed.detailed_error || fallback;
            return {message: msg, id: parsed.id};
        } catch {
            return {message: text};
        }
    } catch {
        return {message: fallback};
    }
}

async function scheduleFetch<T>(pathSuffix: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method || 'GET').toUpperCase();
    const headers: Record<string, string> = {
        'X-Requested-With': 'XMLHttpRequest',
    };

    if (init.body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }

    if (method !== 'GET' && method !== 'HEAD') {
        const csrf = getCSRFTokenFromCookie();
        if (csrf) {
            headers['X-CSRF-Token'] = csrf;
        }
    }

    const response = await fetch(`${getSchedulesBaseUrl()}${pathSuffix}`, {
        ...init,
        method,
        credentials: 'same-origin',
        headers: {
            ...headers,
            ...(init.headers as Record<string, string> | undefined),
        },
    });

    if (!response.ok) {
        const {message, id} = await extractErrorMessage(response);
        throw new ScheduleApiError(message, response.status, id);
    }

    if (response.status === 204) {
        return undefined as T;
    }

    const text = await response.text();
    if (!text) {
        return undefined as T;
    }
    return JSON.parse(text) as T;
}

export async function listAgentSchedules(): Promise<AgentSchedule[]> {
    const data = await scheduleFetch<AgentSchedule[] | null>('');
    return Array.isArray(data) ? data : [];
}

export async function createAgentSchedule(input: CreateAgentScheduleInput): Promise<AgentSchedule> {
    const payload: CreateAgentScheduleInput = {
        title: input.title?.trim() || '',
        prompt: input.prompt.trim(),
        channel_id: input.channel_id?.trim() || '',
        cron_expr: input.cron_expr?.trim() || '',
        interval_seconds: input.interval_seconds || 0,
        driver: input.driver,
        model: input.model?.trim() || '',
        cwd: '',
        runtime_mode: input.runtime_mode,
        enabled: input.enabled ?? true,
    };
    return scheduleFetch<AgentSchedule>('', {
        method: 'POST',
        body: JSON.stringify(payload),
    });
}

export async function updateAgentSchedule(
    scheduleId: string,
    patch: UpdateAgentScheduleInput,
): Promise<AgentSchedule> {
    return scheduleFetch<AgentSchedule>(`/${encodeURIComponent(scheduleId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
    });
}

export async function deleteAgentSchedule(scheduleId: string): Promise<void> {
    await scheduleFetch<void>(`/${encodeURIComponent(scheduleId)}`, {
        method: 'DELETE',
    });
}

export async function runAgentScheduleNow(scheduleId: string): Promise<AgentRun> {
    return scheduleFetch<AgentRun>(`/${encodeURIComponent(scheduleId)}/run`, {
        method: 'POST',
    });
}
