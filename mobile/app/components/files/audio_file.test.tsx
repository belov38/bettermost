// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent} from '@testing-library/react-native';
import React from 'react';

import VoiceAudioStore from '@store/voice_audio_store';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import AudioFile from './audio_file';

jest.mock('@context/server', () => ({
    useServerUrl: () => 'https://example.test',
}));

jest.mock('@hooks/files', () => ({
    useDownloadFileAndPreview: () => ({toggleDownloadAndPreview: jest.fn()}),
}));

jest.mock('@init/credentials', () => ({
    getServerCredentials: jest.fn().mockResolvedValue({token: 'mock-token'}),
}));

describe('AudioFile', () => {
    const file = {
        id: 'voice-1',
        name: 'voice-message-20261210-120000.m4a',
        mime_type: 'audio/mp4',
        extension: 'm4a',
        localPath: 'file:///tmp/voice-1.m4a',
    } as FileInfo;

    beforeEach(() => {
        VoiceAudioStore.setRecording(false);
        VoiceAudioStore.setActivePlayerId(null);
        VoiceAudioStore.setPlaybackRate(1);
    });

    it('renders waveform, displays voiceMeta duration, and cycles playback speed', () => {
        const waveform = Array.from({length: 32}, (_, idx) => 20 + (idx % 70));
        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AudioFile
                file={file}
                voiceMeta={{duration_ms: 12_000, waveform}}
                canDownloadFiles={true}
                enableSecureFilePreview={false}
            />,
        );

        expect(getByTestId('audio-file-voice-1')).toBeTruthy();
        expect(getByTestId('audio-file-timer-voice-1').props.children).toBe('0:12');
        expect(getByTestId('audio-file-waveform-voice-1').props.children).toHaveLength(32);

        const speedBtn = getByTestId('audio-file-speed-voice-1');
        expect(getByText('1×')).toBeTruthy();

        fireEvent.press(speedBtn);
        expect(getByText('1.5×')).toBeTruthy();

        fireEvent.press(speedBtn);
        expect(getByText('2×')).toBeTruthy();
    });

    it('activates player on play press and pauses when recording starts', () => {
        const {getByTestId} = renderWithIntlAndTheme(
            <AudioFile
                file={file}
                canDownloadFiles={true}
                enableSecureFilePreview={false}
            />,
        );

        fireEvent.press(getByTestId('audio-file-play-voice-1'));
        expect(VoiceAudioStore.getActivePlayerId()).not.toBeNull();

        act(() => {
            VoiceAudioStore.setRecording(true);
        });
        expect(VoiceAudioStore.getActivePlayerId()).toBeNull();
    });
});
