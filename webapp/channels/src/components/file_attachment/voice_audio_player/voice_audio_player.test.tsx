// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent} from '@testing-library/react';
import React from 'react';

import type {FileInfo} from '@mattermost/types/files';

import {renderWithContext} from 'tests/react_testing_utils';
import {voicePlaybackCoordinator} from 'utils/voice_message';

import VoiceAudioPlayer from './voice_audio_player';

describe('VoiceAudioPlayer', () => {
    const fileInfo = {
        id: 'audio-file-1',
        name: 'voice-message-20261210-120000.m4a',
        extension: 'm4a',
        mime_type: 'audio/mp4',
        size: 24000,
    } as FileInfo;

    beforeEach(() => {
        voicePlaybackCoordinator.setPlaybackRate(1);
        voicePlaybackCoordinator.stopAll();
    });

    test('renders waveform bars, duration from voiceMeta, and cycles speed', () => {
        const waveform = Array.from({length: 36}, (_, i) => 20 + (i % 60));
        const {getByTestId} = renderWithContext(
            <VoiceAudioPlayer
                fileInfo={fileInfo}
                voiceMeta={{duration_ms: 15_000, waveform}}
                canDownloadFiles={true}
            />,
        );

        expect(getByTestId('voice-audio-player-audio-file-1')).toBeInTheDocument();
        expect(getByTestId('voice-player-time')).toHaveTextContent('0:15');
        expect(getByTestId('voice-player-waveform').children).toHaveLength(36);

        const speedBtn = getByTestId('voice-player-speed-button');
        expect(speedBtn).toHaveTextContent('1×');

        fireEvent.click(speedBtn);
        expect(speedBtn).toHaveTextContent('1.5×');

        fireEvent.click(speedBtn);
        expect(speedBtn).toHaveTextContent('2×');

        fireEvent.click(speedBtn);
        expect(speedBtn).toHaveTextContent('1×');
    });
});
