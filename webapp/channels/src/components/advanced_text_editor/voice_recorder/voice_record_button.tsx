// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {memo, useCallback, useEffect, useRef} from 'react';
import {useIntl} from 'react-intl';

import {
    ChevronUpIcon,
    LockOutlineIcon,
    MicrophoneIcon,
} from '@mattermost/compass-icons/components';
import {WithTooltip} from '@mattermost/shared/components/tooltip';

import type {VoiceRecorderPhase} from './use_voice_recorder';

export const VOICE_LOCK_THRESHOLD_PX = 56;
export const VOICE_CANCEL_THRESHOLD_PX = 92;

export type VoiceGestureDrag = {
    dx: number;
    dy: number;
    cancelProgress: number;
    lockProgress: number;
};

type Props = {
    phase: VoiceRecorderPhase;
    disabled: boolean;
    disabledReason?: string;
    onStartHold: () => void;
    onStartLocked: () => void;
    onLock: () => void;
    onCancel: () => void;
    onReleaseSend: () => void;
    onDragChange: (drag: VoiceGestureDrag) => void;
    drag: VoiceGestureDrag;
};

const ZERO_DRAG: VoiceGestureDrag = {dx: 0, dy: 0, cancelProgress: 0, lockProgress: 0};

const VoiceRecordButton = ({
    phase,
    disabled,
    disabledReason,
    onStartHold,
    onStartLocked,
    onLock,
    onCancel,
    onReleaseSend,
    onDragChange,
    drag,
}: Props) => {
    const {formatMessage} = useIntl();
    const pointerIdRef = useRef<number | null>(null);
    const startPosRef = useRef<{x: number; y: number} | null>(null);
    const gestureEndedRef = useRef(false);
    const axisLockRef = useRef<'none' | 'x' | 'y'>('none');

    const resetGesture = useCallback(() => {
        pointerIdRef.current = null;
        startPosRef.current = null;
        axisLockRef.current = 'none';
        onDragChange(ZERO_DRAG);
    }, [onDragChange]);

    useEffect(() => {
        if (phase !== 'holding') {
            resetGesture();
        }
    }, [phase, resetGesture]);

    const handlePointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
        if (disabled || (e.pointerType === 'mouse' && e.button !== 0) || phase !== 'idle') {
            return;
        }
        e.preventDefault();
        e.stopPropagation();

        pointerIdRef.current = e.pointerId;
        startPosRef.current = {x: e.clientX, y: e.clientY};
        gestureEndedRef.current = false;
        axisLockRef.current = 'none';

        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
            // Pointer capture may fail in synthetic test events
        }

        onStartHold();
    }, [disabled, onStartHold, phase]);

    const handlePointerMove = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
        if (pointerIdRef.current !== e.pointerId || !startPosRef.current || gestureEndedRef.current || phase !== 'holding') {
            return;
        }

        const rawDx = e.clientX - startPosRef.current.x;
        const rawDy = e.clientY - startPosRef.current.y;

        // Lock axis once movement exceeds small deadzone so horizontal cancel and vertical lock feel crisp
        if (axisLockRef.current === 'none' && (Math.abs(rawDx) > 10 || Math.abs(rawDy) > 10)) {
            if (rawDy < -Math.abs(rawDx) * 0.85) {
                axisLockRef.current = 'y';
            } else if (rawDx < -Math.abs(rawDy) * 0.85) {
                axisLockRef.current = 'x';
            }
        }

        const clampedDx = axisLockRef.current === 'y' ? 0 : Math.min(0, rawDx);
        const clampedDy = axisLockRef.current === 'x' ? 0 : Math.min(0, rawDy);

        const lockProgress = Math.min(1, Math.abs(clampedDy) / VOICE_LOCK_THRESHOLD_PX);
        const cancelProgress = Math.min(1, Math.abs(clampedDx) / VOICE_CANCEL_THRESHOLD_PX);

        if (clampedDy <= -VOICE_LOCK_THRESHOLD_PX) {
            gestureEndedRef.current = true;
            resetGesture();
            onLock();
            return;
        }

        if (clampedDx <= -VOICE_CANCEL_THRESHOLD_PX) {
            gestureEndedRef.current = true;
            resetGesture();
            onCancel();
            return;
        }

        onDragChange({
            dx: clampedDx,
            dy: clampedDy,
            cancelProgress,
            lockProgress,
        });
    }, [onCancel, onDragChange, onLock, phase, resetGesture]);

    const handlePointerUp = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
        if (pointerIdRef.current !== e.pointerId) {
            return;
        }
        try {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
            }
        } catch {
            // Ignore
        }

        const alreadyHandled = gestureEndedRef.current;
        gestureEndedRef.current = true;
        resetGesture();

        if (!alreadyHandled && phase === 'holding') {
            onReleaseSend();
        }
    }, [onReleaseSend, phase, resetGesture]);

    const handlePointerCancel = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
        if (pointerIdRef.current !== e.pointerId) {
            return;
        }
        const alreadyHandled = gestureEndedRef.current;
        gestureEndedRef.current = true;
        resetGesture();
        if (!alreadyHandled && phase === 'holding') {
            onCancel();
        }
    }, [onCancel, phase, resetGesture]);

    const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (disabled || phase !== 'idle') {
            return;
        }
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onStartLocked();
        }
    }, [disabled, onStartLocked, phase]);

    const isHolding = phase === 'holding';
    const tooltipTitle = disabledReason || formatMessage({
        id: 'voice_message.record_tooltip',
        defaultMessage: 'Hold to record, slide up to lock',
    });

    const lockOffsetY = Math.round(drag.dy * 0.45);
    const micTranslateX = Math.round(drag.dx * 0.25);
    const micTranslateY = Math.round(drag.dy * 0.35);

    return (
        <div className={classNames('VoiceRecordButtonWrapper', {holding: isHolding})}>
            {isHolding && (
                <div
                    className={classNames('VoiceRecordLockPill', {
                        approaching: drag.lockProgress > 0.55,
                    })}
                    style={{
                        transform: `translateY(${lockOffsetY}px) scale(${1 + (drag.lockProgress * 0.12)})`,
                    }}
                    aria-hidden='true'
                    data-testid='voice-lock-pill'
                >
                    <LockOutlineIcon size={16}/>
                    <ChevronUpIcon
                        size={14}
                        className='VoiceRecordLockPill__chevron'
                    />
                </div>
            )}
            <WithTooltip
                title={tooltipTitle}
                disabled={isHolding}
            >
                <button
                    type='button'
                    className={classNames('VoiceRecordButton', {
                        disabled,
                        holding: isHolding,
                        cancelling: drag.cancelProgress > 0.5,
                    })}
                    style={isHolding ? {
                        transform: `translate(${micTranslateX}px, ${micTranslateY}px) scale(${1.18 - (drag.cancelProgress * 0.14)})`,
                    } : undefined}
                    data-testid='VoiceRecordButton'
                    aria-label={formatMessage({
                        id: 'voice_message.record_aria_label',
                        defaultMessage: 'Record voice message',
                    })}
                    disabled={disabled}
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerCancel}
                    onKeyDown={handleKeyDown}
                    onContextMenu={(e) => e.preventDefault()}
                >
                    <MicrophoneIcon
                        size={18}
                        color='currentColor'
                    />
                </button>
            </WithTooltip>
        </div>
    );
};

export default memo(VoiceRecordButton);
