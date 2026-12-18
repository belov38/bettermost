// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, renderHook} from '@testing-library/react-native';
import {AudioModule} from 'expo-audio';
import {Platform} from 'react-native';

import {useVoiceRecorder} from './use_voice_recorder';

jest.mock('react-intl', () => ({...jest.requireActual('react-intl'), useIntl: () => ({formatMessage: () => ''})}));
jest.mock('@context/server', () => ({useServerUrl: () => 'https://example.com'}));
jest.mock('@actions/remote/file', () => ({}));
jest.mock('@actions/remote/post', () => ({}));
jest.mock('@calls/state', () => ({
    getCurrentCall: () => null,
    getGlobalCallsState: () => ({}),
    observeCurrentCall: () => ({subscribe: () => ({unsubscribe: jest.fn()})}),
}));
jest.mock('@utils/permission/microphone', () => ({requestMicrophonePermission: async () => true}));
jest.mock('expo-audio', () => ({
    AudioQuality: {HIGH: 96},
    IOSOutputFormat: {MPEG4AAC: 'aac '},
    setAudioModeAsync: jest.fn(),
    setIsAudioActiveAsync: jest.fn(),
    AudioModule: {
        AudioRecorder: jest.fn().mockImplementation(() => {
            return {
                prepareToRecordAsync: jest.fn(),
                record: jest.fn(),
                getStatus: () => ({durationMillis: 160, isRecording: true}),
                stop: jest.fn(),
                release: jest.fn(),
            };
        }),
    },
}));

describe.each(['ios', 'android'] as const)('voice hold on %s', (platform) => {
    const original = Platform.OS;

    afterEach(() => {
        Platform.OS = original;
        jest.useRealTimers();
    });

    it('keeps recording until the user cancels', async () => {
        Platform.OS = platform;
        jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
        const {result} = renderHook(() => useVoiceRecorder({channelId: 'channel', currentUserId: 'user', rootId: '', maxFileSize: 1000000}));
        await act(async () => {
            await result.current.startHold();
        });
        expect(AudioModule.AudioRecorder).toHaveBeenLastCalledWith(expect.objectContaining({
            sampleRate: 44100,
            outputFormat: platform === 'ios' ? 'aac ' : 'mpeg4',
        }));
        act(() => {
            jest.advanceTimersByTime(160);
        });
        expect(result.current.phase).toBe('holding');
        expect(result.current.elapsedMs).toBe(160);
        await act(async () => {
            await result.current.cancelRecording();
        });
        expect(result.current.phase).toBe('idle');
    });
});
