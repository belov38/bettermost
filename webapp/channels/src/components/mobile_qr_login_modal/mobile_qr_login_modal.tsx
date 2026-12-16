// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector, useStore} from 'react-redux';

import {LockOutlineIcon, ShieldCheckOutlineIcon} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import {GenericModal} from '@mattermost/components';
import type {ServerError} from '@mattermost/types/errors';
import type {MobileQRLoginToken} from '@mattermost/types/users';

import {createMobileQRLoginToken, revokeSession} from 'mattermost-redux/actions/users';
import {Client4} from 'mattermost-redux/client';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {closeModal} from 'actions/views/modals';

import {ModalIdentifiers} from 'utils/constants';
import {mobileQRLoginKey} from 'utils/mobile_qr_login';

import type {GlobalState} from 'types/store';
import type {MobileQRLoginRedeemed} from 'types/store/views';

import './mobile_qr_login_modal.scss';

type Props = {
    onExited?: () => void;
    onHide?: () => void;
};

type State = {status: 'private'} |
{status: 'cancelled'} |
{status: 'loading'} |
{status: 'ready'; token: MobileQRLoginToken; expiresAt: number; totalSeconds: number} |
{status: 'error'; forbidden: boolean};

const HTTP_FORBIDDEN = 403;

type UnusedCode = {
    value: string;
    cancellationRequested: boolean;
};

function pendingCode(token?: MobileQRLoginToken): UnusedCode | null {
    // Older servers expire unused codes on their own and have no cancellation endpoint.
    if (!token?.can_revoke) {
        return null;
    }
    try {
        const value = new URL(token.link).searchParams.get('t');
        return value ? {value, cancellationRequested: false} : null;
    } catch {
        return null;
    }
}

// Never store the code in Redux, a URL, or an error message.
async function cancelCode(code: UnusedCode) {
    try {
        const result = await Client4.revokeMobileQRLoginToken(code.value);
        return result.status === 'OK';
    } catch {
        // A mobile sign-in could have won the race. Do not report a successful cancellation.
        return false;
    }
}

function secondsUntil(expiresAt: number, now: number) {
    return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

function formatCountdown(totalSeconds: number) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

type CodeSource = {
    sessionId: string;
    codeKey?: string;
    priorDeviceSessionId?: string;
};

type RedeemedStageProps = {
    redeemed: MobileQRLoginRedeemed;
    onBackToCode?: () => void;
};

type RevokeStatus = 'idle' | 'pending' | 'done' | 'error';

function RedeemedStage({redeemed, onBackToCode}: RedeemedStageProps) {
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
            {onBackToCode && (
                <p className='MobileQRLoginModal__instructions'>
                    <FormattedMessage
                        id='mobile_qr_login_modal.unknown_code'
                        defaultMessage='This phone may have used a code from another tab. Check the device before signing it out.'
                        description='A phone signed in on this workstation but an older server did not identify the code'
                    />
                </p>
            )}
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
            {onBackToCode && (
                <Button
                    type='button'
                    emphasis='secondary'
                    onClick={onBackToCode}
                    disabled={revokeStatus === 'pending'}
                >
                    <FormattedMessage
                        id='mobile_qr_login_modal.back_to_code'
                        defaultMessage='Back to my code'
                        description='Return to the private sign-in dialog after a device notice without a matching code'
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
    const store = useStore<GlobalState>();

    const [state, setState] = useState<State>({status: 'private'});
    const [concealed, setConcealed] = useState(false);
    const [source, setSource] = useState<CodeSource | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const requestId = useRef(0);
    const unusedCode = useRef<UnusedCode | null>(null);
    const [cancellation, setCancellation] = useState<'pending' | 'failed' | null>(null);

    const redeemed = useSelector((globalState: GlobalState) => (
        source?.codeKey ? globalState.views.mobileQRLogin.redemptions[source.codeKey] : undefined
    ));

    // During a rolling upgrade an older node can redeem a newer node's code.
    // The session-only event identifies the phone, never the tab or its code.
    const deviceNotice = useSelector((globalState: GlobalState) => {
        if (!source) {
            return undefined;
        }
        const event = globalState.views.mobileQRLogin.redemptions[source.sessionId];
        return event?.sessionId === source.priorDeviceSessionId ? undefined : event;
    });
    const device = redeemed ?? deviceNotice;

    useEffect(() => {
        if (!redeemed || state.status !== 'ready') {
            return;
        }

        unusedCode.current = null;
    }, [redeemed, state]);

    const discardUnusedCode = useCallback(() => {
        requestId.current += 1;
        const code = unusedCode.current;
        unusedCode.current = null;
        if (code) {
            cancelCode(code);
        }
    }, []);

    const cancel = async () => {
        const code = unusedCode.current;
        if (!code || cancellation === 'pending') {
            return;
        }
        const currentRequest = ++requestId.current;
        code.cancellationRequested = true;
        setCancellation('pending');
        setConcealed(true);
        const cancelled = await cancelCode(code);

        // A retry can race the original request after a history restore. Accept
        // a confirmation from either attempt, only for this outstanding code.
        if (unusedCode.current !== code) {
            return;
        }
        if (cancelled) {
            unusedCode.current = null;
            setState({status: 'cancelled'});
            setCancellation(null);
        } else if (currentRequest === requestId.current) {
            setCancellation('failed');
        }
    };

    const generate = useCallback(async () => {
        discardUnusedCode();
        setCancellation(null);
        const currentRequest = ++requestId.current;
        const startedAt = Date.now();
        setConcealed(false);
        setState({status: 'loading'});

        const result = await dispatch(createMobileQRLoginToken());
        if (currentRequest !== requestId.current) {
            const lateCode = pendingCode(result.data);
            if (lateCode) {
                cancelCode(lateCode);
            }
            return;
        }

        if ('error' in result && result.error) {
            const error = result.error as ServerError;
            setState({status: 'error', forbidden: error.status_code === HTTP_FORBIDDEN});
            return;
        }

        const token = result.data as MobileQRLoginToken;
        unusedCode.current = pendingCode(token);
        const receivedAt = Date.now();
        const hasExpiresIn = typeof token.expires_in === 'number' && Number.isFinite(token.expires_in) && token.expires_in > 0;
        const expiresAt = hasExpiresIn ? startedAt + (token.expires_in! * 1000) : token.expires_at;
        const totalSeconds = hasExpiresIn ? Math.ceil(token.expires_in!) : Math.max(1, secondsUntil(token.expires_at, receivedAt));

        const prior = store.getState().views.mobileQRLogin.redemptions[token.session_id];
        setSource({
            sessionId: token.session_id,
            codeKey: token.code_id ? mobileQRLoginKey(token.session_id, token.code_id) : undefined,
            priorDeviceSessionId: prior?.sessionId,
        });
        setNow(receivedAt);
        setState({status: 'ready', token, expiresAt, totalSeconds});
    }, [dispatch, discardUnusedCode, store]);

    useEffect(() => {
        // A personal code may still be valid when switching back from a presentation.
        const concealIfHidden = () => {
            if (document.hidden) {
                setConcealed(true);
            } else {
                setNow(Date.now());
            }
        };
        const handlePageHide = (event: PageTransitionEvent) => {
            if (event.persisted && unusedCode.current?.cancellationRequested) {
                // A cached page can lose its request. Keep the code concealed
                // and let the user retry unless the server confirms success.
                setCancellation('failed');
                return;
            }
            discardUnusedCode();

            // The back/forward cache keeps React mounted. Never restore a
            // discarded code or leave its invalidated request spinning.
            setState((current) => (current.status === 'ready' || current.status === 'loading' ? {status: 'private'} : current));
            setCancellation(null);
            setConcealed(false);
        };
        document.addEventListener('visibilitychange', concealIfHidden);
        window.addEventListener('pagehide', handlePageHide);
        window.addEventListener('pageshow', concealIfHidden);
        return () => {
            discardUnusedCode();
            window.removeEventListener('pagehide', handlePageHide);
            window.removeEventListener('pageshow', concealIfHidden);
            document.removeEventListener('visibilitychange', concealIfHidden);
        };
    }, [discardUnusedCode]);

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

    const showGate = state.status === 'private' || (state.status === 'ready' && concealed && !isExpired);
    let stage: React.ReactNode;
    if (state.status === 'cancelled') {
        stage = (
            <>
                <p role='status'>
                    <FormattedMessage
                        id='mobile_qr_login_modal.cancelled'
                        defaultMessage='This code has been cancelled.'
                        description='Server confirmed that this one-time QR code cannot be used anymore'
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
    } else if (cancellation && !isExpired) {
        stage = cancellation === 'pending' ? (
            <p role='status'>
                <FormattedMessage
                    id='mobile_qr_login_modal.cancelling'
                    defaultMessage='Cancelling code…'
                    description='Removing a personal QR sign-in code on the server'
                />
            </p>
        ) : (
            <p
                role='alert'
                className='MobileQRLoginModal__error'
            >
                <FormattedMessage
                    id='mobile_qr_login_modal.cancel_failed'
                    defaultMessage='Cancellation could not be confirmed. The code may still work. Check your active sessions if someone else saw it.'
                    description='Warning if a mobile QR code could not be invalidated'
                />
            </p>
        );
    } else if (state.status === 'private' || showGate) {
        stage = (
            <>
                <ShieldCheckOutlineIcon
                    size={40}
                    aria-hidden={true}
                />
                <p className='MobileQRLoginModal__instructions'>
                    <FormattedMessage
                        id='mobile_qr_login_modal.prepare'
                        defaultMessage='Have your phone ready. Stop sharing your screen before showing the code.'
                        description='Before generating or revealing a private QR sign-in token'
                    />
                </p>
                <Button
                    type='button'
                    emphasis='primary'
                    onClick={() => {
                        if (state.status === 'private') {
                            generate();
                        } else {
                            setNow(Date.now());
                            setConcealed(false);
                        }
                    }}
                >
                    <FormattedMessage
                        id='mobile_qr_login_modal.show_private_code'
                        defaultMessage='Show my sign-in code'
                        description='Deliberately request or reveal a one-time sign-in QR code'
                    />
                </Button>
            </>
        );
    } else if (state.status === 'loading') {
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
                draggable={false}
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

    const backToCode = !redeemed && source && deviceNotice ? () => {
        setSource({...source, priorDeviceSessionId: deviceNotice.sessionId});
        setConcealed(true);
        setNow(Date.now());
    } : undefined;

    const doneButton = device && (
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
                defaultMessage: 'Sign in on your phone',
                description: 'Personal sign-in on a second device, separate from inviting a coworker',
            })}
            onHide={() => {
                discardUnusedCode();
                onHide?.();
            }}
            onExited={onExited}
            footerContent={doneButton}
        >
            <div className='MobileQRLoginModal__body'>
                {device ? (
                    <RedeemedStage
                        key={device.sessionId}
                        redeemed={device}
                        onBackToCode={backToCode}
                    />
                ) : (
                    <>
                        <div className='MobileQRLoginModal__warning'>
                            <LockOutlineIcon
                                size={20}
                                aria-hidden={true}
                            />
                            <div>
                                <strong>
                                    <FormattedMessage
                                        id='mobile_qr_login_modal.private_warning'
                                        defaultMessage='Never share this code or a screenshot'
                                        description='Safety warning before and during display of a personal sign-in token'
                                    />
                                </strong>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.private_reason'
                                    defaultMessage='Anyone who scans it can sign in as you. Use a team invitation for colleagues.'
                                    description='Distinguishes personal login from inviting someone to the workspace'
                                />
                            </div>
                        </div>
                        {state.status === 'ready' && !isExpired && !concealed && (
                            <p className='MobileQRLoginModal__instructions'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.instructions'
                                    defaultMessage='Scan with your own phone. This code works once and expires in {seconds, plural, one {# second} other {# seconds}}.'
                                    description='How to use a personal, time-limited sign-in QR code'
                                    values={{seconds: state.totalSeconds}}
                                />
                            </p>
                        )}
                        <div className={showGate || state.status === 'cancelled' ? 'MobileQRLoginModal__gate' : 'MobileQRLoginModal__stage'}>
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
                        {state.status === 'ready' && !isExpired && state.token.can_revoke && (
                            <Button
                                type='button'
                                emphasis='secondary'
                                onClick={cancel}
                                disabled={cancellation === 'pending'}
                            >
                                <FormattedMessage
                                    id='mobile_qr_login_modal.cancel_code'
                                    defaultMessage='Cancel code'
                                    description='Immediately disable this unused QR sign-in code'
                                />
                            </Button>
                        )}
                    </>
                )}
            </div>
        </GenericModal>
    );
}
