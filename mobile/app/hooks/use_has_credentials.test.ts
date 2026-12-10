// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useManagedConfig} from '@mattermost/react-native-emm';
import {renderHook, waitFor} from '@testing-library/react-native';

import {getAllServerCredentials} from '@init/credentials';

import {useHasCredentials} from './use_has_credentials';

jest.mock('@init/credentials', () => ({
    getAllServerCredentials: jest.fn(),
}));

jest.mock('@mattermost/react-native-emm', () => ({
    useManagedConfig: jest.fn(),
}));

describe('useHasCredentials', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(useManagedConfig).mockReturnValue({});
    });

    it('returns false when EMM restricts servers and stored credentials exist only for a disallowed server', async () => {
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://disallowed.example.com', token: 'token-1', userId: 'u1'},
        ]);

        const {result} = renderHook(() => useHasCredentials());

        await waitFor(() => {
            expect(result.current).toBe(false);
        });
    });

    it('returns true when stored credentials match the EMM-allowed server', async () => {
        jest.mocked(useManagedConfig).mockReturnValue({
            allowOtherServers: 'false',
            serverUrl: 'https://allowed.example.com',
        });
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://disallowed.example.com', token: 'token-1', userId: 'u1'},
            {serverUrl: 'https://allowed.example.com', token: 'token-2', userId: 'u2'},
        ]);

        const {result} = renderHook(() => useHasCredentials());

        await waitFor(() => {
            expect(result.current).toBe(true);
        });
    });

    it('returns true when EMM does not restrict other servers and any credentials exist', async () => {
        jest.mocked(getAllServerCredentials).mockResolvedValue([
            {serverUrl: 'https://any.example.com', token: 'token-1', userId: 'u1'},
        ]);

        const {result} = renderHook(() => useHasCredentials());

        await waitFor(() => {
            expect(result.current).toBe(true);
        });
    });
});
