// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DeepLink} from '@constants';
import {parseDeepLink} from '@utils/deep_link';

import type {DeepLinkWithData} from '@typings/launch';

export type ScannedQrResult =
    | {
        type: 'mobile_qr_login';
        rawPayload: string;
        deepLink: DeepLinkWithData;
        serverUrl: string;
        token: string;
    }
    | {
        type: 'server';
        rawPayload: string;
        serverUrl: string;
        deepLink: DeepLinkWithData;
    }
    | {
        type: 'invalid';
        rawPayload: string;
    };

const EXPLICIT_SCHEME_REGEX = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const ALLOWED_SCHEMES = new Set(['https', 'http', 'bettermost']);
const UNSAFE_CHARS_REGEX = /[\s\u0000-\u001F\u007F\\]/;
const DNS_LABEL_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const BRACKETED_IPV6_REGEX = /^\[([0-9a-fA-F:.]+)\](?::(\d+))?$/;
const IPV6_HEX_GROUP_REGEX = /^[0-9a-fA-F]{1,4}$/;
const TLD_REGEX = /^(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9-]{2,})$/;

function isValidPort(rawPort: string): boolean {
    if (!/^\d+$/.test(rawPort)) {
        return false;
    }
    const port = Number(rawPort);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidIpv4(host: string): boolean {
    const match = IPV4_REGEX.exec(host);
    if (!match) {
        return false;
    }
    return match.slice(1).every((octet) => {
        if (octet.length > 1 && octet.startsWith('0')) {
            return false;
        }
        const value = Number(octet);
        return value >= 0 && value <= 255;
    });
}

function isValidHostname(host: string, requireQualifiedOrSpecial: boolean): boolean {
    if (!host || host.length > 253) {
        return false;
    }

    if (host.toLowerCase() === 'localhost') {
        return true;
    }

    if (isValidIpv4(host)) {
        return true;
    }

    // Reject malformed all-numeric dot-separated strings like "999.999.999.999" or "3.14".
    if (/^[\d.]+$/.test(host)) {
        return false;
    }

    const labels = host.split('.');
    if (!labels.every((label) => DNS_LABEL_REGEX.test(label))) {
        return false;
    }

    if (requireQualifiedOrSpecial) {
        if (labels.length < 2) {
            return false;
        }
        return TLD_REGEX.test(labels[labels.length - 1]);
    }

    return true;
}

function isValidIpv6(addr: string): boolean {
    if (!addr || !addr.includes(':')) {
        return false;
    }

    const hasDoubleColon = addr.includes('::');
    let left: string[];
    let right: string[];

    if (hasDoubleColon) {
        const parts = addr.split('::');
        if (parts.length !== 2) {
            return false;
        }
        left = parts[0] ? parts[0].split(':') : [];
        right = parts[1] ? parts[1].split(':') : [];
    } else {
        left = addr.split(':');
        right = [];
    }

    let ipv4Groups = 0;
    const trailingList = hasDoubleColon ? right : left;
    const lastSegment = trailingList.length > 0 ? trailingList[trailingList.length - 1] : undefined;
    if (lastSegment && lastSegment.includes('.')) {
        if (!isValidIpv4(lastSegment)) {
            return false;
        }
        trailingList.pop();
        ipv4Groups = 2;
    }

    if (!left.every((group) => IPV6_HEX_GROUP_REGEX.test(group)) || !right.every((group) => IPV6_HEX_GROUP_REGEX.test(group))) {
        return false;
    }

    const totalGroups = left.length + right.length + ipv4Groups;
    return hasDoubleColon ? totalGroups < 8 : totalGroups === 8;
}

function isValidAuthority(authority: string, requireQualifiedOrSpecial: boolean): boolean {
    if (!authority || authority.includes('@') || /%40|%2f|%5c/i.test(authority)) {
        return false;
    }

    if (authority.startsWith('[')) {
        const ipv6Match = BRACKETED_IPV6_REGEX.exec(authority);
        if (!ipv6Match) {
            return false;
        }
        const [, ipv6Addr, port] = ipv6Match;
        if (!isValidIpv6(ipv6Addr)) {
            return false;
        }
        if (port !== undefined && !isValidPort(port)) {
            return false;
        }
        return true;
    }

    const colonIndex = authority.indexOf(':');
    if (colonIndex !== -1) {
        // Reject multiple colons (unbracketed IPv6 or non-URL syntax like WIFI:T:WPA;...)
        if (authority.indexOf(':', colonIndex + 1) !== -1) {
            return false;
        }
        const host = authority.slice(0, colonIndex);
        const port = authority.slice(colonIndex + 1);
        if (!isValidPort(port)) {
            return false;
        }
        return isValidHostname(host, requireQualifiedOrSpecial);
    }

    return isValidHostname(authority, requireQualifiedOrSpecial);
}

function hasPathTraversalOrBadEncoding(rawPath: string): boolean {
    if (!rawPath) {
        return false;
    }

    const checkSegments = (pathStr: string) => {
        if (pathStr.includes('\\')) {
            return true;
        }
        const segments = pathStr.split('/');
        return segments.some((segment) => segment === '.' || segment === '..' || /^\.{2,}$/.test(segment));
    };

    if (checkSegments(rawPath)) {
        return true;
    }

    try {
        const decoded = decodeURIComponent(rawPath);
        return checkSegments(decoded);
    } catch {
        return true;
    }
}

// A configured SiteURL is an installation address, not an onboarding link.
// Validate its authority and path without interpreting route names such as /landing.
export function isValidServerAddress(address: string): boolean {
    const match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(address);
    if (!match || UNSAFE_CHARS_REGEX.test(address) || !isValidAuthority(match[1], false)) {
        return false;
    }

    const path = match[2] || '';
    if (hasPathTraversalOrBadEncoding(path)) {
        return false;
    }

    const decoded = decodeURIComponent(path);
    return !/[\u0000-\u001F\u007F?#%]/.test(decoded) && !/\/login\/+(mobile_qr|one_time_link)(\/|$)/i.test(decoded);
}

/**
 * Classifies a scanned QR code payload into a Mobile QR Login link, a Bettermost
 * server URL (onboarding / landing / invite / plain host), or an invalid payload.
 */
export function parseServerQrPayload(rawPayload: string): ScannedQrResult {
    if (typeof rawPayload !== 'string') {
        return {type: 'invalid', rawPayload: ''};
    }

    if (!rawPayload || UNSAFE_CHARS_REGEX.test(rawPayload)) {
        return {type: 'invalid', rawPayload};
    }

    let explicitScheme: 'http' | 'https' | 'bettermost' | undefined;
    let remainder = rawPayload;

    const schemeMatch = EXPLICIT_SCHEME_REGEX.exec(rawPayload);
    if (schemeMatch) {
        const scheme = schemeMatch[1].toLowerCase();
        if (!ALLOWED_SCHEMES.has(scheme)) {
            return {type: 'invalid', rawPayload};
        }
        explicitScheme = scheme as 'http' | 'https' | 'bettermost';
        remainder = rawPayload.slice(schemeMatch[0].length);
    } else if (/^[/?#.-]/.test(rawPayload)) {
        return {type: 'invalid', rawPayload};
    }

    const authorityEnd = remainder.search(/[/?#]/);
    const authority = authorityEnd === -1 ? remainder : remainder.slice(0, authorityEnd);
    const tail = authorityEnd === -1 ? '' : remainder.slice(authorityEnd);

    if (!isValidAuthority(authority, !explicitScheme)) {
        return {type: 'invalid', rawPayload};
    }

    const pathEnd = tail.search(/[?#]/);
    const rawPath = pathEnd === -1 ? tail : tail.slice(0, pathEnd);
    if (hasPathTraversalOrBadEncoding(rawPath)) {
        return {type: 'invalid', rawPayload};
    }

    const candidateUrl = explicitScheme ? `${explicitScheme}://${remainder}` : `https://${rawPayload}`;
    const parsed = parseDeepLink(candidateUrl, true);

    if (parsed.type === DeepLink.Invalid || !parsed.data?.serverUrl) {
        return {type: 'invalid', rawPayload};
    }

    if (parsed.type === DeepLink.MobileQrLogin && 'token' in parsed.data) {
        return {
            type: 'mobile_qr_login',
            rawPayload,
            deepLink: parsed,
            serverUrl: parsed.data.serverUrl,
            token: parsed.data.token,
        };
    }

    if (parsed.type === DeepLink.MagicLink) {
        return {type: 'invalid', rawPayload};
    }

    const serverUrl = (explicitScheme === 'http' || explicitScheme === 'https') ?
        `${explicitScheme}://${parsed.data.serverUrl}` :
        parsed.data.serverUrl;

    return {
        type: 'server',
        rawPayload,
        serverUrl,
        deepLink: {
            type: DeepLink.Server,
            url: candidateUrl,
            data: {serverUrl},
        },
    };
}
