// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import Emm from '@mattermost/react-native-emm';
import Clipboard from '@react-native-clipboard/clipboard';
import {createIntl} from 'react-intl';

import {getConfigValue} from '@queries/servers/system';
import {showSnackBar} from '@utils/snack_bar';

import {copyServerAddress, getCopyableServerAddress} from './address';

jest.mock('@mattermost/react-native-emm', () => ({
    addListener: jest.fn(),
    setAppGroupId: jest.fn(),
    getManagedConfig: jest.fn(() => ({})),
}));
jest.mock('@react-native-clipboard/clipboard', () => ({
    setString: jest.fn(),
}));
jest.mock('@database/manager', () => ({
    getServerDatabaseAndOperator: jest.fn(() => ({database: {}})),
}));
jest.mock('@queries/servers/system', () => ({getConfigValue: jest.fn()}));
jest.mock('@utils/snack_bar', () => ({showSnackBar: jest.fn()}));

describe('copying a server address', () => {
    const intl = createIntl({locale: 'en', messages: {}});

    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(Emm.getManagedConfig).mockReturnValue({});
    });

    it.each([
        ['https://company.example/', 'https://company.example'],
        ['https://company.example/teams/accounting///?token=secret#fragment', 'https://company.example/teams/accounting'],
        ['https://company.example:8443/tenant.v2/#private', 'https://company.example:8443/tenant.v2'],
        ['http://intranet:8065/team', 'http://intranet:8065/team'],
        ['https://[::1]:8080/mobile/', 'https://[::1]:8080/mobile'],
        ['https://company.example/team/landing?invite=secret', 'https://company.example/team/landing'],
        ['https://company.example/team/landing', 'https://company.example/team/landing'],
        ['https://company.example/a%20b/Reports/', 'https://company.example/a%20b/Reports'],
    ])('preserves the base address and installation path in %s', (raw, expected) => {
        expect(getCopyableServerAddress(raw)).toBe(expected);
    });

    it.each([
        'bettermost://company.example',
        'https://username:password@company.example/',
        'https://company.example/team/login/mobile_qr?t=secret',
        'https://company.example/login/one_time_link?t=secret',
        'https://company.example/team/login%2Fmobile_qr?t=secret',
        'https://company.example/team/login/%6Fne_time_link?t=secret',
        'https://company.example/team/%23secret',
        'https://company.example/%2e%2e/token',
        'https://company.example/tenant%3Ftoken%3Dsecret',
        'https://company.example:65536',
        'https://company .example/team',
        'https://company.example/team%0a/login',
        'https://company.example/%252e%252e/token',
        'https://company.example/%zz',
        'not a server address',
        '',
    ])('rejects malformed, private and sign-in URLs, including %s', (raw) => {
        expect(getCopyableServerAddress(raw)).toBeUndefined();
    });

    it('uses the configured public site without secrets and confirms the copy', async () => {
        jest.mocked(getConfigValue).mockResolvedValueOnce('https://public.example/team/landing/?x=secret#personal');
        await copyServerAddress('https://internal.example', intl);
        expect(Clipboard.setString).toHaveBeenCalledWith('https://public.example/team/landing');
        expect(showSnackBar).toHaveBeenCalledWith(expect.objectContaining({customMessage: 'Server address copied'}));
    });

    it('supports signed-out servers without a loaded database', async () => {
        jest.mocked(getConfigValue).mockRejectedValueOnce(new Error('No database'));
        await copyServerAddress('https://company.example/tenant/?secret#other', intl);
        expect(Clipboard.setString).toHaveBeenCalledWith('https://company.example/tenant');
    });

    it('does not copy or claim success if the device stops allowing copy and paste', async () => {
        jest.mocked(getConfigValue).mockResolvedValueOnce('https://company.example');
        const pending = copyServerAddress('https://internal.example', intl);
        jest.mocked(Emm.getManagedConfig).mockReturnValue({copyAndPasteProtection: 'true'});
        await pending;
        expect(Clipboard.setString).not.toHaveBeenCalled();
        expect(showSnackBar).not.toHaveBeenCalled();
    });

    it('shows a non-sensitive error instead of writing an invalid link to the clipboard', async () => {
        jest.mocked(getConfigValue).mockResolvedValueOnce('not a server');
        await copyServerAddress('https://user:password@company.example', intl);
        expect(Clipboard.setString).not.toHaveBeenCalled();
        expect(showSnackBar).toHaveBeenCalledWith(expect.objectContaining({
            customMessage: 'Couldn’t copy the server address',
            type: 'error',
        }));
    });
});
