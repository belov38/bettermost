// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {renderHook} from '@testing-library/react-native';
import {Platform, StatusBar} from 'react-native';

import useAgentStatusBar from './use_agent_status_bar';

const mockNavigation = {setOptions: jest.fn()};

jest.mock('expo-router', () => ({
    useNavigation: () => mockNavigation,
    useFocusEffect: (effect: () => () => void) => require('react').useEffect(effect, [effect]),
}));

describe('agent status bar contrast', () => {
    const original = Platform.OS;
    afterEach(() => {
        Platform.OS = original;
        jest.restoreAllMocks();
    });

    it('uses dark Android icons on a light composer and light icons on the sidebar', () => {
        Platform.OS = 'android';
        const {rerender, unmount} = renderHook((background: string) => useAgentStatusBar(background), {initialProps: '#ffffff'});
        expect(mockNavigation.setOptions).toHaveBeenLastCalledWith({statusBarStyle: 'dark', statusBarBackgroundColor: '#ffffff'});
        rerender('#101828');
        expect(mockNavigation.setOptions).toHaveBeenLastCalledWith({statusBarStyle: 'light', statusBarBackgroundColor: '#101828'});
        unmount();
        expect(mockNavigation.setOptions).toHaveBeenLastCalledWith({statusBarStyle: undefined, statusBarBackgroundColor: undefined});
    });

    it('restores the previous status bar style on iOS', () => {
        Platform.OS = 'ios';
        const push = jest.spyOn(StatusBar, 'pushStackEntry');
        const pop = jest.spyOn(StatusBar, 'popStackEntry');
        const {unmount} = renderHook(() => useAgentStatusBar('#101828'));
        expect(push).toHaveBeenCalledWith({barStyle: 'light-content'});
        unmount();
        expect(pop).toHaveBeenCalledWith(push.mock.results[0].value);
    });
});
