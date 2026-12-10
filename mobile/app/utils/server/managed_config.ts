// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm from '@mattermost/react-native-emm';
import urlParse from 'url-parse';

import {stripTrailingSlashes} from '@utils/url';

type ParsedServerTarget = {
    explicitScheme?: 'http' | 'https';
    hostname: string;
    rawPort: string;
    pathname: string;
};

const HTTP_SCHEME_REGEX = /^https?:\/\//i;
const ANY_SCHEME_REGEX = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Ensures scheme-less host[:port][/path] inputs get an explicit http(s):// scheme
 * before urlParse/sanitizeUrl so host:port is never misread as a URL protocol.
 * Leaves explicit non-HTTP(S) schemes (e.g. ftp://) intact so callers can reject them.
 */
export function normalizeServerInputUrl(rawUrl: string, useHttp = false): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return '';
    }
    if (HTTP_SCHEME_REGEX.test(trimmed)) {
        return trimmed;
    }
    if (ANY_SCHEME_REGEX.test(trimmed)) {
        return trimmed;
    }
    return `${useHttp ? 'http' : 'https'}://${stripTrailingSlashes(trimmed)}`;
}

function parseServerTarget(rawUrl: string): ParsedServerTarget | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }

    if (HTTP_SCHEME_REGEX.test(trimmed)) {
        const parsed = urlParse(trimmed);
        if (!parsed.hostname) {
            return null;
        }
        return {
            explicitScheme: parsed.protocol.toLowerCase() === 'http:' ? 'http' : 'https',
            hostname: parsed.hostname.toLowerCase(),
            rawPort: parsed.port || '',
            pathname: (parsed.pathname || '').replace(/\/+$/, ''),
        };
    }

    if (ANY_SCHEME_REGEX.test(trimmed)) {
        return null;
    }

    const cleaned = stripTrailingSlashes(trimmed);
    const slashIndex = cleaned.indexOf('/');
    const authority = slashIndex === -1 ? cleaned : cleaned.slice(0, slashIndex);

    // Extract explicit port before urlParse so default-port normalization for https (:443) or http (:80) never strips it.
    const explicitPortMatch = authority.match(/^(?:\[[^\]]+\]|[^:]+):(\d+)$/);
    const explicitPort = explicitPortMatch?.[1] || '';

    const parsed = urlParse(`https://${cleaned}`);
    if (!parsed.hostname) {
        return null;
    }

    return {
        explicitScheme: undefined,
        hostname: parsed.hostname.toLowerCase(),
        rawPort: explicitPort,
        pathname: (parsed.pathname || '').replace(/\/+$/, ''),
    };
}

/**
 * Returns a canonical comparison key that includes the explicit (or effective managed) scheme,
 * lowercased host/port, case-sensitive path segments (e.g. /Tenant vs /tenant), and whether
 * EMM restriction is active. Including scheme and EMM restriction state ensures an HTTP <-> HTTPS
 * or allowOtherServers 'true' -> 'false' update produces a distinct key and invalidates pending work.
 */
export function getServerAttemptKey(rawUrl: string, managedConfig?: ManagedConfig): string {
    const parsed = parseServerTarget(rawUrl);
    const baseKey = parsed ? (() => {
        const managedParsed = managedConfig?.serverUrl ? parseServerTarget(managedConfig.serverUrl) : null;
        const scheme = parsed.explicitScheme ?? managedParsed?.explicitScheme ?? 'https';
        const effectivePort = parsed.rawPort || (scheme === 'http' ? '80' : '443');
        return `${scheme}://${parsed.hostname}:${effectivePort}${parsed.pathname}`;
    })() : stripTrailingSlashes(rawUrl.trim());

    if (isManagedServerRestricted(managedConfig)) {
        const managedTarget = parseServerTarget(managedConfig!.serverUrl!);
        let managedScope = managedConfig!.serverUrl!.trim();
        if (managedTarget) {
            const managedScheme = managedTarget.explicitScheme ?? 'https';
            const managedPort = managedTarget.rawPort || (managedScheme === 'http' ? '80' : '443');
            managedScope = `${managedScheme}://${managedTarget.hostname}:${managedPort}${managedTarget.pathname}`;
        }
        return `restricted:${managedScope}|${baseKey}`;
    }

    return `unrestricted|${baseKey}`;
}

export function isManagedServerRestricted(managedConfig?: ManagedConfig): boolean {
    return Boolean(managedConfig?.allowOtherServers === 'false' && managedConfig?.serverUrl?.trim());
}

export function isManagedHttpsServer(managedConfig?: ManagedConfig): boolean {
    if (!isManagedServerRestricted(managedConfig)) {
        return false;
    }
    return /^https:\/\//i.test(managedConfig!.serverUrl!.trim());
}

/**
 * Compares a target server URL against an EMM-managed server URL using:
 * - case-insensitive hostname
 * - case-sensitive pathname (trailing slashes stripped)
 * - explicit scheme match when both specify schemes (or when requireResolvedSchemeMatch is true)
 * - effective port match (443 for https, 80 for http)
 */
export function matchesManagedServer(
    managedServerUrl: string,
    targetUrl: string,
    options?: {requireResolvedSchemeMatch?: boolean},
): boolean {
    const managed = parseServerTarget(managedServerUrl);
    const target = parseServerTarget(targetUrl);
    if (!managed || !target) {
        return false;
    }

    if (managed.hostname !== target.hostname) {
        return false;
    }

    if (managed.pathname !== target.pathname) {
        return false;
    }

    if (managed.explicitScheme) {
        if (target.explicitScheme) {
            if (target.explicitScheme !== managed.explicitScheme) {
                return false;
            }
        } else if (options?.requireResolvedSchemeMatch) {
            return false;
        }
    }

    const effectiveScheme = target.explicitScheme ?? managed.explicitScheme ?? 'https';
    const managedScheme = managed.explicitScheme ?? effectiveScheme;
    const targetScheme = target.explicitScheme ?? effectiveScheme;

    const managedPort = managed.rawPort || (managedScheme === 'http' ? '80' : '443');
    const targetPort = target.rawPort || (targetScheme === 'http' ? '80' : '443');

    return managedPort === targetPort;
}

export function isServerBlockedByManagedConfig(
    targetUrl: string,
    managedConfig: ManagedConfig | undefined = Emm.getManagedConfig<ManagedConfig>(),
    options?: {requireResolvedSchemeMatch?: boolean},
): boolean {
    if (!isManagedServerRestricted(managedConfig)) {
        return false;
    }
    return !matchesManagedServer(managedConfig!.serverUrl!, targetUrl, options);
}
