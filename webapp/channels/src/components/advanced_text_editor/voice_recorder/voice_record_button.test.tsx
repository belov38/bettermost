// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent} from '@testing-library/react';
import React from 'react';

import {renderWithContext} from 'tests/react_testing_utils';

import VoiceRecordButton, {
    VOICE_CANCEL_THRESHOLD_PX,
    VOICE_LOCK_THRESHOLD_PX,
    type VoiceGestureDrag,
} from './voice_record_button';

const zeroDrag: VoiceGestureDrag = {dx: 0, dy: 0, cancelProgress: 0, lockProgress: 0};

function dispatchPointer(target: Element, type: string, init: {button?: number; pointerId?: number; clientX?: number; clientY?: number}) {
    const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: init.button ?? 0,
        clientX: init.clientX ?? 0,
        clientY: init.clientY ?? 0,
    });
    Object.defineProperty(event, 'pointerId', {value: init.pointerId ?? 1});
    Object.defineProperty(event, 'pointerType', {value: 'mouse'});
    fireEvent(target, event);
}

describe('VoiceRecordButton gestures', () => {
    const baseProps = {
        phase: 'idle' as const,
        disabled: false,
        onStartHold: jest.fn(),
        onStartLocked: jest.fn(),
        onLock: jest.fn(),
        onCancel: jest.fn(),
        onReleaseSend: jest.fn(),
        onDragChange: jest.fn(),
        drag: zeroDrag,
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('starts hold on pointerDown and sends on pointerUp while holding', () => {
        const {getByTestId, rerender} = renderWithContext(<VoiceRecordButton {...baseProps}/>);
        const btn = getByTestId('VoiceRecordButton');

        dispatchPointer(btn, 'pointerdown', {button: 0, pointerId: 1, clientX: 200, clientY: 500});
        expect(baseProps.onStartHold).toHaveBeenCalledTimes(1);

        rerender(
            <VoiceRecordButton
                {...baseProps}
                phase='holding'
            />,
        );

        expect(getByTestId('voice-lock-pill')).toBeInTheDocument();

        dispatchPointer(btn, 'pointerup', {pointerId: 1, clientX: 200, clientY: 500});
        expect(baseProps.onReleaseSend).toHaveBeenCalledTimes(1);
    });

    test('locks hands-free recording when sliding up past threshold', () => {
        const {getByTestId, rerender} = renderWithContext(<VoiceRecordButton {...baseProps}/>);
        const btn = getByTestId('VoiceRecordButton');

        dispatchPointer(btn, 'pointerdown', {button: 0, pointerId: 2, clientX: 200, clientY: 500});
        rerender(
            <VoiceRecordButton
                {...baseProps}
                phase='holding'
            />,
        );

        dispatchPointer(btn, 'pointermove', {pointerId: 2, clientX: 200, clientY: 500 - VOICE_LOCK_THRESHOLD_PX - 10});
        expect(baseProps.onLock).toHaveBeenCalledTimes(1);

        // Releasing after locking must NOT trigger release-to-send
        dispatchPointer(btn, 'pointerup', {pointerId: 2, clientX: 200, clientY: 420});
        expect(baseProps.onReleaseSend).not.toHaveBeenCalled();
    });

    test('cancels recording when sliding left past threshold', () => {
        const {getByTestId, rerender} = renderWithContext(<VoiceRecordButton {...baseProps}/>);
        const btn = getByTestId('VoiceRecordButton');

        dispatchPointer(btn, 'pointerdown', {button: 0, pointerId: 3, clientX: 200, clientY: 500});
        rerender(
            <VoiceRecordButton
                {...baseProps}
                phase='holding'
            />,
        );

        dispatchPointer(btn, 'pointermove', {pointerId: 3, clientX: 200 - VOICE_CANCEL_THRESHOLD_PX - 10, clientY: 500});
        expect(baseProps.onCancel).toHaveBeenCalledTimes(1);

        dispatchPointer(btn, 'pointerup', {pointerId: 3, clientX: 80, clientY: 500});
        expect(baseProps.onReleaseSend).not.toHaveBeenCalled();
    });

    test('starts locked recording via keyboard Enter/Space for accessibility', () => {
        const {getByTestId} = renderWithContext(<VoiceRecordButton {...baseProps}/>);
        fireEvent.keyDown(getByTestId('VoiceRecordButton'), {key: 'Enter'});
        expect(baseProps.onStartLocked).toHaveBeenCalledTimes(1);
    });
});
