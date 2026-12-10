// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DeepLink} from '@constants';

import {parseServerQrPayload} from './qr_scanner';

describe('parseServerQrPayload', () => {
    const validToken = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';

    describe('Mobile QR Login payloads', () => {
        it.each([
            [
                `bettermost://chat.example.com/login/mobile_qr?t=${validToken}`,
                'chat.example.com',
            ],
            [
                `https://chat.example.com/login/mobile_qr?t=${validToken}`,
                'chat.example.com',
            ],
            [
                `https://chat.example.com/subpath/login/mobile_qr?t=${validToken}`,
                'chat.example.com/subpath',
            ],
            [
                `bettermost://chat.example.com:8443/mm/login/mobile_qr?t=${validToken}`,
                'chat.example.com:8443/mm',
            ],
            [
                `http://192.168.1.10:8065/login/mobile_qr?t=${validToken}`,
                '192.168.1.10:8065',
            ],
        ])('classifies %s as mobile_qr_login', (payload, expectedServerUrl) => {
            const result = parseServerQrPayload(payload);

            expect(result).toEqual({
                type: 'mobile_qr_login',
                rawPayload: payload,
                serverUrl: expectedServerUrl,
                token: validToken,
                deepLink: expect.objectContaining({
                    type: DeepLink.MobileQrLogin,
                    data: {
                        serverUrl: expectedServerUrl,
                        token: validToken,
                    },
                }),
            });
        });

        it('rejects mobile_qr links with missing or malformed tokens', () => {
            expect(parseServerQrPayload('https://chat.example.com/login/mobile_qr').type).toBe('invalid');
            expect(parseServerQrPayload('bettermost://chat.example.com/login/mobile_qr?t=').type).toBe('invalid');
            expect(parseServerQrPayload('https://chat.example.com/login/mobile_qr?t=tooshort').type).toBe('invalid');
            expect(parseServerQrPayload('https://chat.example.com/login/mobile_qr?t=bad!token').type).toBe('invalid');
        });
    });

    describe('Server onboarding, landing, invite, and plain URL payloads', () => {
        it.each([
            ['bettermost://chat.example.com', 'chat.example.com'],
            ['bettermost://chat.example.com/', 'chat.example.com'],
            ['bettermost://chat.example.com/mm', 'chat.example.com/mm'],
            ['bettermost://chat.example.com/landing', 'chat.example.com'],
            ['bettermost://chat.example.com/mm/LANDING', 'chat.example.com/mm'],
            ['bettermost://chat.example.com/subpath/signup_user_complete/?id=invite123', 'chat.example.com/subpath'],
            ['https://chat.example.com', 'https://chat.example.com'],
            ['https://chat.example.com/', 'https://chat.example.com'],
            ['https://chat.example.com/mm', 'https://chat.example.com/mm'],
            ['http://192.168.1.10:8065', 'http://192.168.1.10:8065'],
            ['http://192.168.1.10:8065/mm/landing', 'http://192.168.1.10:8065/mm'],
            ['https://chat.example.com/landing', 'https://chat.example.com'],
            ['https://chat.example.com/LANDING/', 'https://chat.example.com'],
            ['https://chat.example.com/signup_user_complete/?id=invite123', 'https://chat.example.com'],
            ['https://chat.example.com/tenant.v2/landing', 'https://chat.example.com/tenant.v2'],
            ['https://chat.example.com/myteam/channels/town-square', 'https://chat.example.com'],
            ['HTTPS://CHAT.EXAMPLE.COM/landing', 'https://chat.example.com'],
            ['https://intranet:8065', 'https://intranet:8065'],
            ['chat.example.com', 'chat.example.com'],
            ['chat.example.com:8443/mm', 'chat.example.com:8443/mm'],
            ['chat.example.com/mm/landing', 'chat.example.com/mm'],
            ['192.168.1.10:8065', '192.168.1.10:8065'],
            ['localhost:8065', 'localhost:8065'],
            ['[::1]:8065', '[::1]:8065'],
            ['[2001:db8::1]', '[2001:db8::1]'],
            ['[2001:0db8:85a3:0000:0000:8a2e:0370:7334]:8065', '[2001:0db8:85a3:0000:0000:8a2e:0370:7334]:8065'],
            ['https://[::1]:8065/landing', 'https://[::1]:8065'],
            ['https://[2001:db8::1]/landing', 'https://[2001:db8::1]'],
        ])('classifies %s as server (%s)', (payload, expectedServerUrl) => {
            const result = parseServerQrPayload(payload);

            expect(result).toEqual({
                type: 'server',
                rawPayload: payload,
                serverUrl: expectedServerUrl,
                deepLink: {
                    type: DeepLink.Server,
                    url: expect.any(String),
                    data: {serverUrl: expectedServerUrl},
                },
            });
        });
    });

    describe('Invalid and rejected payloads', () => {
        it.each([
            '',
            '   ',
            ' https://chat.example.com/landing',
            'https://chat.example.com/landing ',
            '\thttps://chat.example.com/landing',
            'https://chat.example.com/landing\n',
            'https://chat.example.com/landing\r',
            '\u0000https://chat.example.com/landing',
            `  https://chat.example.com/login/mobile_qr?t=${validToken}  `,
            'hello',
            'hello world',
            'not-a-valid-server',
            'WIFI:T:WPA;S:MyNetwork;P:secret;;',
            'mailto:user@example.com',
            /* eslint-disable no-script-url */
            'javascript:alert(1)',
            'javascript://chat.example.com/%0aalert(1)',
            /* eslint-enable no-script-url */
            'vbscript:msgbox(1)',
            'data:text/html,<script>alert(1)</script>',
            'tel:+15551234567',
            'tel:12345',
            'sms:5551234',
            'ftp://chat.example.com',
            'file:///etc/passwd',
            'ssh://chat.example.com',
            'BEGIN:VCARD\nVERSION:3.0\nEND:VCARD',
            'https://user:pass@chat.example.com',
            'https://@chat.example.com',
            'bettermost://user@chat.example.com/landing',
            'https://user%40chat.example.com',
            'user@chat.example.com',
            'https://chat.example.com/../etc/passwd',
            'https://chat.example.com/mm/../../secret',
            'https://chat.example.com/%2e%2e/secret',
            'https://chat.example.com/%252e%252e/secret',
            'https://chat.example.com/./landing',
            'bettermost://chat.example.com/..',
            'chat.example.com/foo/../bar',
            'https://chat.example.com\\@evil.com',
            'https://',
            'bettermost://',
            'https:///only-path',
            'https://chat.example.com:0',
            'https://chat.example.com:70000',
            'chat.example.com:99999',
            '999.999.999.999',
            '[1:2:3]',
            'https://[1:2:3]/landing',
            '[::1::2]',
            '[1:2:3:4:5:6:7:8:9]',
            '[gggg::1]',
            '[12345::1]',
            '[:1]',
            '[::ffff:999.1.1.1]',
            '12345',
            '3.14',
            'foo.123',
            'https://chat.example.com/login/one_time_link?t=a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
            'https://chat.example.com/%ZZ',
        ])('rejects %j as invalid', (payload) => {
            expect(parseServerQrPayload(payload)).toEqual({
                type: 'invalid',
                rawPayload: payload,
            });
        });

        it('handles non-string inputs defensively', () => {
            expect(parseServerQrPayload(null as unknown as string)).toEqual({
                type: 'invalid',
                rawPayload: '',
            });
            expect(parseServerQrPayload(undefined as unknown as string)).toEqual({
                type: 'invalid',
                rawPayload: '',
            });
        });
    });
});
