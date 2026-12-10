// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import {Button} from '@mattermost/compass-ui/components/button';
import {GenericModal} from '@mattermost/components';
import type {ServerError} from '@mattermost/types/errors';
import type {MobileQRLoginToken} from '@mattermost/types/users';

import {createMobileQRLoginToken, revokeSession} from 'mattermost-redux/actions/users';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {closeModal} from 'actions/views/modals';

import {ModalIdentifiers} from 'utils/constants';

import type {GlobalState} from 'types/store';
import type {MobileQRLoginRedeemed} from 'types/store/views';

import './mobile_qr_login_modal.scss';

type Props = {
    onExited?: () => void;
    onHide?: () => void;
};

type State = {status: 'loading'} |
{status: 'ready'; token: MobileQRLoginToken; expiresAt: number; totalSeconds: number} |
{status: 'error'; forbidden: boolean};

const HTTP_FORBIDDEN = 403;

function secondsUntil(expiresAt: number, now: number) {
    return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

function formatCountdown(totalSeconds: number) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

type RedeemedStageProps = {
    redeemed: MobileQRLoginRedeemed;
};

type RevokeStatus = 'idle' | 'pending' | 'done' | 'error';

function RedeemedStage({redeemed}: RedeemedStageProps) {
    const dispatch = useDispatch();
    const currentUserId = useSelector(getCurrentUserId);
    const [revokeStatus, setRevokeStatus] = useState<RevokeStatus>('idle');
    const revokeRequestId = useRef(0);

    useEffect(() => {
        return () => {
            revokeRequestId.current += 1;
        };
    }, []);

    const handleRevoke = useCallback(async () => {
        const currentRequest = ++revokeRequestId.current;
        setRevokeStatus('pending');
        const result = await dispatch(revokeSession(currentUserId, redeemed.sessionId));
        if (currentRequest !== revokeRequestId.current) {
            return;
        }
        setRevokeStatus('error' in result && result.error ? 'error' : 'done');
    }, [dispatch, currentUserId, redeemed.sessionId]);

    let variant = 'neither';
    if (redeemed.platform && redeemed.os && redeemed.platform !== redeemed.os) {
        variant = 'both';
    } else if (redeemed.platform) {
        variant = 'platform';
    } else if (redeemed.os) {
        variant = 'os';
    }

    return (
        <div className='MobileQRLoginModal__redeemed'>
            <p
                role='status'
                className='MobileQRLoginModal__status'
            >
                <FormattedMessage
                    id='mobile_qr_login_modal.signed_in'
                    defaultMessage='{variant, select, both {Signed in on {platform} ({os}) just now.} platform {Signed in on {platform} just now.} os {Signed in on {os} just now.} other {Signed in on a mobile device just now.}}'
                    values={{variant, platform: redeemed.platform, os: redeemed.os}}
                />
            </p>
            {revokeStatus === 'done' ? (
                <p
                    role='status'
                    className='MobileQRLoginModal__status'
                >
                    <FormattedMessage
                        id='mobile_qr_login_modal.device_signed_out'
                        defaultMessage='Device signed out.'
                    />
                </p>
            ) : (
                <Button
                    type='button'
                    emphasis='tertiary'
                    destructive={true}
                    loading={revokeStatus === 'pending'}
                    onClick={handleRevoke}
                >
                    <FormattedMessage
                        id='mobile_qr_login_modal.sign_out_device'
                        defaultMessage='Not you? Sign out that device'
                    />
                </Button>
            )}
            {revokeStatus === 'error' && (
                <p
                    role='alert'
                    className='MobileQRLoginModal__error'
                >
                    <FormattedMessage
                        id='mobile_qr_login_modal.sign_out_device_error'
                        defaultMessage="Couldn't sign out that device. Try again from Profile > Security > View and Log Out of Active Sessions."
                    />
                </p>
            )}
        </div>
    );
}

export default function MobileQRLoginModal({onExited, onHide}: Props) {
    const intl = useIntl();
    const dispatch = useDispatch();

    const [state, setState] = useState<State>({status: 'loading'});
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const requestId = useRef(0);

    const redeemed = useSelector((globalState: GlobalState) => (
        sessionId ? globalState.views.mobileQRLogin.redeemedBySourceSessionId[sessionId] ?? null : null
    ));

    const generate = useCallback(async () => {
        const currentRequest = ++requestId.current;
        const startedAt = Date.now();
        setState({status: 'loading'});

        const result = await dispatch(createMobileQRLoginToken());
        if (currentRequest !== requestId.current) {
            return;
        }

        if ('error' in result && result.error) {
            const error = result.error as ServerError;
            setState({status: 'error', forbidden: error.status_code === HTTP_FORBIDDEN});
            return;
        }

        const token = result.data as MobileQRLoginToken;
        const receivedAt = Date.now();
        const hasExpiresIn = typeof token.expires_in === 'number' && Number.isFinite(token.expires_in) && token.expires_in > 0;
        const expiresAt = hasExpiresIn ? startedAt + (token.expires_in! * 1000) : token.expires_at;
        const totalSeconds = hasExpiresIn ? Math.ceil(token.expires_in!) : Math.max(1, secondsUntil(token.expires_at, receivedAt));
        setSessionId(token.session_id);
        setNow(receivedAt);
        setState({status: 'ready', token, expiresAt, totalSeconds});
    }, [dispatch]);

    useEffect(() => {
        generate();

        return () => {
            requestId.current += 1;
        };
    }, [generate]);

    const expiresAt = state.status === 'ready' ? state.expiresAt : 0;
    const isExpired = state.status === 'ready' && now >= expiresAt;

    useEffect(() => {
        if (state.status !== 'ready' || isExpired) {
            return undefined;
        }

        const interval = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(interval);
    }, [state.status, expiresAt, isExpired]);

    const generateButton = (label: React.ReactNode) => (
        <Button
            type='button'
            emphasis='secondary'
            onClick={generate}
        >
            {label}
        </Button>
    );

    let stage: React.ReactNode;
    if (state.status === 'loading') {
        stage = (
            <p
                role='status'
                className='MobileQRLoginModal__status'
            >
                <FormattedMessage
                    id='mobile_qr_login_modal.loading'
                    defaultMessage='Generating code…'
                />
            </p>
        );
    } else if (state.status === 'error') {
        stage = (
            <>
                <p
                    role='alert'
                    className='MobileQRLoginModal__status'
                >
                    {state.forbidden ? (
                        <FormattedMessage
                            id='mobile_qr_login_modal.error.forbidden'
                            defaultMessage="You can't create a sign-in code from this session."
                        />
                    ) : (
                        <FormattedMessage
                            id='mobile_qr_login_modal.error.generic'
                            defaultMessage="We couldn't generate a sign-in code. Try again."
                        />
                    )}
                </p>
                {!state.forbidden && generateButton(
                    <FormattedMessage
                        id='mobile_qr_login_modal.retry'
                        defaultMessage='Try again'
                    />,
                )}
            </>
        );
    } else if (isExpired) {
        stage = (
            <>
                <p
                    role='status'
                    className='MobileQRLoginModal__status'
                >
                    <FormattedMessage
                        id='mobile_qr_login_modal.expired'
                        defaultMessage='This code has expired.'
                    />
                </p>
                {generateButton(
                    <FormattedMessage
                        id='mobile_qr_login_modal.generate_new'
                        defaultMessage='Generate new code'
                    />,
                )}
            </>
        );
    } else {
        stage = (
            <img
                className='MobileQRLoginModal__qr'
                src={`data:image/png;base64,${state.token.qr_code}`}
                alt={intl.formatMessage({
                    id: 'mobile_qr_login_modal.qr_alt',
                    defaultMessage: 'QR code to sign in to the Bettermost mobile app',
                })}
            />
        );
    }

    const handleDone = useCallback(() => {
        dispatch(closeModal(ModalIdentifiers.MOBILE_QR_LOGIN));
    }, [dispatch]);

    const doneButton = redeemed && (
        <Button
            type='button'
            emphasis='primary'
            onClick={handleDone}
        >
            <FormattedMessage
                id='mobile_qr_login_modal.done'
                defaultMessage='Done'
            />
        </Button>
    );

    return (
        <GenericModal
            id='mobileQRLoginModal'
            className='MobileQRLoginModal'
            compassDesign={true}
            modalHeaderText={intl.formatMessage({
                id: 'mobile_qr_login_modal.title',
                defaultMessage: 'Sign in on mobile',
            })}
            onHide={onHide}
            onExited={onExited}
            footerContent={doneButton}
        >
            <div className='MobileQRLoginModal__body'>
                {redeemed ? (
                    <RedeemedStage
                        key={redeemed.sessionId}
                        redeemed={redeemed}
                    />
                ) : (
                    <>
                        <p className='MobileQRLoginModal__instructions'>
                            {state.status === 'ready' && !isExpired ? (
                                <FormattedMessage
                                    id='mobile_qr_login_modal.instructions'
                                    defaultMessage="Scan this code with your phone's camera to sign in to the Bettermost mobile app. The code works once and expires in {seconds, plural, one {# second} other {# seconds}}. Don't share it."
                                    values={{seconds: state.totalSeconds}}
                                />
                            ) : (
                                <FormattedMessage
                                    id='mobile_qr_login_modal.instructions_generic'
                                    defaultMessage="Scan the code with your phone's camera to sign in to the Bettermost mobile app. The code works once and expires quickly. Don't share it."
                                />
                            )}
                        </p>
                        <div className='MobileQRLoginModal__stage'>
                            {stage}
                        </div>
                        {state.status === 'ready' && !isExpired && (
                            <p className='MobileQRLoginModal__countdown'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.countdown'
                                    defaultMessage='Expires in {time}'
                                    values={{time: formatCountdown(secondsUntil(expiresAt, now))}}
                                />
                            </p>
                        )}
                    </>
                )}
            </div>
        </GenericModal>
    );
}
