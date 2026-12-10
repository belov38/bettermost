// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    getServerAttemptKey,
    isManagedHttpsServer,
    isManagedServerRestricted,
    isServerBlockedByManagedConfig,
    matchesManagedServer,
    normalizeServerInputUrl,
} from './managed_config';

describe('managed_config utilities', () => {
    describe('normalizeServerInputUrl', () => {
        it('adds https:// to scheme-less host:port/subpath without misreading host as scheme', () => {
            expect(normalizeServerInputUrl('chat.example.com:8443/sub')).toBe('https://chat.example.com:8443/sub');
            expect(normalizeServerInputUrl('chat.example.com:8443/sub', true)).toBe('http://chat.example.com:8443/sub');
            expect(normalizeServerInputUrl('localhost:8065')).toBe('https://localhost:8065');
        });

        it('preserves explicit http(s) and non-http schemes', () => {
            expect(normalizeServerInputUrl('https://chat.example.com:8443/sub')).toBe('https://chat.example.com:8443/sub');
            expect(normalizeServerInputUrl('http://chat.example.com:8065')).toBe('http://chat.example.com:8065');
            expect(normalizeServerInputUrl('ftp://chat.example.com')).toBe('ftp://chat.example.com');
        });
    });

    describe('matchesManagedServer', () => {
        it('matches equivalent host, scheme, effective port, and case-sensitive path', () => {
            expect(matchesManagedServer('https://Corp.Example.com/TenantA/', 'https://corp.example.com:443/TenantA')).toBe(true);
            expect(matchesManagedServer('https://corp.example.com:8443/Sub', 'corp.example.com:8443/Sub')).toBe(true);
            expect(matchesManagedServer('http://corp.example.com', 'http://corp.example.com:80')).toBe(true);
        });

        it('rejects scheme downgrades, port mismatches, and case-distinct paths', () => {
            expect(matchesManagedServer('https://corp.example.com', 'http://corp.example.com')).toBe(false);
            expect(matchesManagedServer('https://corp.example.com', 'https://corp.example.com:8443')).toBe(false);
            expect(matchesManagedServer('https://corp.example.com/TenantA', 'https://corp.example.com/tenanta')).toBe(false);
            expect(matchesManagedServer('https://corp.example.com', 'corp.example.com', {requireResolvedSchemeMatch: true})).toBe(false);
        });

        it('preserves explicit :443 on scheme-less targets when comparing against http managed servers', () => {
            expect(matchesManagedServer('http://chat.example.com', 'chat.example.com:443')).toBe(false);
            expect(matchesManagedServer('http://chat.example.com:443', 'chat.example.com:443')).toBe(true);
            expect(matchesManagedServer('https://chat.example.com', 'chat.example.com:80')).toBe(false);
            expect(matchesManagedServer('https://chat.example.com', 'chat.example.com:443')).toBe(true);
            expect(matchesManagedServer('https://[2001:db8::1]:8443/Sub', '[2001:db8::1]:8443/Sub')).toBe(true);
        });
    });

    describe('getServerAttemptKey', () => {
        it('includes scheme, lowercases host, and preserves case-sensitive path segments', () => {
            expect(getServerAttemptKey('https://Chat.Example.com/Tenant/')).toBe('unrestricted|https://chat.example.com:443/Tenant');
            expect(getServerAttemptKey('chat.example.com/tenant')).toBe('unrestricted|https://chat.example.com:443/tenant');
            expect(getServerAttemptKey('chat.example.com/Tenant')).not.toBe(getServerAttemptKey('chat.example.com/tenant'));
        });

        it('produces distinct keys when scheme or allowOtherServers restriction changes', () => {
            expect(getServerAttemptKey('http://chat.example.com')).toBe('unrestricted|http://chat.example.com:80');
            expect(getServerAttemptKey('https://chat.example.com')).toBe('unrestricted|https://chat.example.com:443');
            expect(getServerAttemptKey('http://chat.example.com')).not.toBe(getServerAttemptKey('https://chat.example.com'));
            expect(getServerAttemptKey('chat.example.com', {serverUrl: 'http://chat.example.com'})).toBe('unrestricted|http://chat.example.com:80');
            expect(getServerAttemptKey('chat.example.com', {serverUrl: 'https://chat.example.com'})).toBe('unrestricted|https://chat.example.com:443');
            expect(getServerAttemptKey('https://chat.example.com', {allowOtherServers: 'true', serverUrl: 'https://chat.example.com'})).not.toBe(
                getServerAttemptKey('https://chat.example.com', {allowOtherServers: 'false', serverUrl: 'https://chat.example.com'}),
            );
        });
    });

    describe('isServerBlockedByManagedConfig & helpers', () => {
        it('only restricts when allowOtherServers is explicitly false and serverUrl is set', () => {
            expect(isManagedServerRestricted({serverUrl: 'https://corp.example.com'})).toBe(false);
            expect(isManagedServerRestricted({allowOtherServers: 'true', serverUrl: 'https://corp.example.com'})).toBe(false);
            expect(isServerBlockedByManagedConfig('https://other.example.com', {allowOtherServers: 'true', serverUrl: 'https://corp.example.com'})).toBe(false);
            expect(isServerBlockedByManagedConfig('https://other.example.com', {allowOtherServers: 'false', serverUrl: 'https://corp.example.com'})).toBe(true);
            expect(isManagedHttpsServer({allowOtherServers: 'false', serverUrl: 'https://corp.example.com'})).toBe(true);
            expect(isManagedHttpsServer({allowOtherServers: 'false', serverUrl: 'http://corp.example.com'})).toBe(false);
        });
    });
});
