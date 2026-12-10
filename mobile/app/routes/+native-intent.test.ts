// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {router} from 'expo-router';

import {Launch, Sso} from '@constants';
import {getActiveServerUrl} from '@init/credentials';
import {determineRouteFromLaunchProps} from '@init/launch';
import {dismissBottomSheet, dismissToStackRoot, propsToParams} from '@screens/navigation';
import {NavigationStore} from '@store/navigation_store';
import {alertInvalidDeepLink, parseAndHandleDeepLink} from '@utils/deep_link';

import {redirectSystemPath} from './+native-intent';

jest.mock('@init/credentials', () => ({
    getActiveServerUrl: jest.fn(),
}));
jest.mock('@init/launch', () => ({
    determineRouteFromLaunchProps: jest.fn(),
}));
jest.mock('@screens/navigation', () => ({
    dismissBottomSheet: jest.fn().mockResolvedValue(undefined),
    dismissToStackRoot: jest.fn().mockResolvedValue(undefined),
    propsToParams: jest.requireActual('@screens/navigation').propsToParams,
}));
jest.mock('@utils/deep_link');

describe('redirectSystemPath', () => {
    describe('initial', () => {
        it('should route a cold start deep link to the root without parsing it', async () => {
            expect(await redirectSystemPath({path: 'mattermost://192.168.2.104:8065/team/channels/town-square', initial: true})).toBe('/');
            expect(parseAndHandleDeepLink).not.toHaveBeenCalled();
        });

        it('should return null for an SSO callback so the launch logic does not read it as a server', async () => {
            expect(await redirectSystemPath({path: `${Sso.REDIRECT_URL_SCHEME}callback`, initial: true})).toBeNull();
        });

        it('should route an attacker controlled path to the root', async () => {
            expect(await redirectSystemPath({path: 'mattermost:///(modals)/pdf_viewer?filePath=/x', initial: true})).toBe('/');
        });
    });

    beforeEach(() => {
        jest.clearAllMocks();
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: false});
        jest.mocked(getActiveServerUrl).mockResolvedValue('https://qr.example.com');
        jest.mocked(determineRouteFromLaunchProps).mockResolvedValue({
            route: '/(authenticated)/(home)',
            params: {launchType: Launch.Normal, serverUrl: 'https://qr.example.com', coldStart: false},
        });
        jest.spyOn(NavigationStore, 'isModalOpen').mockReturnValue(false);
    });

    it('should return null without parsing a url that has no host', async () => {
        expect(await redirectSystemPath({path: 'mattermost:///(modals)/pdf_viewer?filePath=/x', initial: false})).toBeNull();
        expect(parseAndHandleDeepLink).not.toHaveBeenCalled();
    });

    it('should return null without parsing an SSO callback', async () => {
        expect(await redirectSystemPath({path: `${Sso.REDIRECT_URL_SCHEME}callback`, initial: false})).toBeNull();
        expect(parseAndHandleDeepLink).not.toHaveBeenCalled();
    });

    it('should return null and not alert when the deep link is handled', async () => {
        const path = 'https://community.mattermost.com/team/channels/town-square';

        expect(await redirectSystemPath({path, initial: false})).toBeNull();
        expect(parseAndHandleDeepLink).toHaveBeenCalledWith(path, undefined, undefined, true);
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
        expect(dismissBottomSheet).not.toHaveBeenCalled();
        expect(dismissToStackRoot).not.toHaveBeenCalled();
        expect(determineRouteFromLaunchProps).not.toHaveBeenCalled();
        expect(router.replace).not.toHaveBeenCalled();
    });

    it('should return null without the invalid link alert when the deep link handling already alerted', async () => {
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: true, alertShown: true});

        const path = 'bettermost://community.example.com/login/mobile_qr?t=token';

        expect(await redirectSystemPath({path, initial: false})).toBeNull();
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
        expect(router.replace).not.toHaveBeenCalled();
    });

    it('should return null and alert when the deep link handling errors', async () => {
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: true});

        expect(await redirectSystemPath({path: 'mattermost://pdf_viewer?filePath=/x', initial: false})).toBeNull();
        expect(alertInvalidDeepLink).toHaveBeenCalledTimes(1);
        expect(router.replace).not.toHaveBeenCalled();
    });

    it('should dismiss sheets/modals and replace the route with authenticated home after warm-start QR sign-in', async () => {
        const events: string[] = [];
        jest.mocked(dismissBottomSheet).mockImplementation(async () => {
            events.push('dismissBottomSheet');
        });
        jest.mocked(dismissToStackRoot).mockImplementation(async () => {
            events.push('dismissToStackRoot');
        });
        jest.mocked(router.replace).mockImplementation(() => {
            events.push('router.replace');
        });
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: false, signedIn: true});

        const path = 'bettermost://qr.example.com/login/mobile_qr?t=token';
        const result = await redirectSystemPath({path, initial: false});

        expect(result).toBeNull();
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
        expect(getActiveServerUrl).toHaveBeenCalledTimes(1);
        expect(determineRouteFromLaunchProps).toHaveBeenCalledWith({
            launchType: Launch.Normal,
            serverUrl: 'https://qr.example.com',
            coldStart: false,
        });
        expect(router.replace).toHaveBeenCalledWith({
            pathname: '/(authenticated)/(home)',
            params: propsToParams({
                launchType: Launch.Normal,
                serverUrl: 'https://qr.example.com',
                coldStart: false,
            }),
        });
        expect(events).toEqual(['dismissBottomSheet', 'dismissToStackRoot', 'router.replace']);
    });

    it('should pass coldStart true on warm-start QR sign-in when needsEntry is true', async () => {
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: false, signedIn: true, needsEntry: true});
        jest.mocked(determineRouteFromLaunchProps).mockResolvedValue({
            route: '/(authenticated)/(home)',
            params: {launchType: Launch.Normal, serverUrl: 'https://qr.example.com', coldStart: true},
        });

        const path = 'bettermost://qr.example.com/login/mobile_qr?t=token';
        const result = await redirectSystemPath({path, initial: false});

        expect(result).toBeNull();
        expect(determineRouteFromLaunchProps).toHaveBeenCalledWith({
            launchType: Launch.Normal,
            serverUrl: 'https://qr.example.com',
            coldStart: true,
        });
        expect(router.replace).toHaveBeenCalledWith({
            pathname: '/(authenticated)/(home)',
            params: propsToParams({
                launchType: Launch.Normal,
                serverUrl: 'https://qr.example.com',
                coldStart: true,
            }),
        });
    });

    it('should dismiss nested modals and route to select_team when the signed-in account has no teams', async () => {
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: false, signedIn: true});
        jest.mocked(NavigationStore.isModalOpen).
            mockReturnValueOnce(true).
            mockReturnValueOnce(false);
        jest.mocked(determineRouteFromLaunchProps).mockResolvedValue({
            route: '/(authenticated)/select_team',
            params: {launchType: Launch.Normal, serverUrl: 'https://qr.example.com', coldStart: false},
        });

        const path = 'bettermost://qr.example.com/login/mobile_qr?t=token';
        const result = await redirectSystemPath({path, initial: false});

        expect(result).toBeNull();
        expect(dismissBottomSheet).toHaveBeenCalledTimes(1);
        expect(dismissToStackRoot).toHaveBeenCalledTimes(2);
        expect(router.replace).toHaveBeenCalledWith({
            pathname: '/(authenticated)/select_team',
            params: propsToParams({
                launchType: Launch.Normal,
                serverUrl: 'https://qr.example.com',
                coldStart: false,
            }),
        });
    });

    it('should not navigate when a warm-start QR link returns signedIn false', async () => {
        (parseAndHandleDeepLink as jest.Mock).mockResolvedValue({error: false, signedIn: false});

        const path = 'bettermost://qr.example.com/login/mobile_qr?t=token';
        expect(await redirectSystemPath({path, initial: false})).toBeNull();
        expect(dismissBottomSheet).not.toHaveBeenCalled();
        expect(dismissToStackRoot).not.toHaveBeenCalled();
        expect(determineRouteFromLaunchProps).not.toHaveBeenCalled();
        expect(router.replace).not.toHaveBeenCalled();
    });

    it.each([
        'bettermost://chat.example.com/landing',
        'https://chat.example.com/landing',
        'bettermost://chat.example.com/subpath/signup_user_complete/?id=abc123',
    ])('should forward warm-start server onboarding link %s with asServer enabled', async (path) => {
        expect(await redirectSystemPath({path, initial: false})).toBeNull();
        expect(parseAndHandleDeepLink).toHaveBeenCalledWith(path, undefined, undefined, true);
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
    });
});
