// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useId, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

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

import type {GlobalState} from 'types/store';
import type {MobileQRLoginRedeemed} from 'types/store/views';

import './mobile_qr_login_modal.scss';

type Props = {
    onExited?: () => void;
    onHide?: () => void;
};

type State = {status: 'private'} |
{status: 'cancelled'} |
{status: 'inactive'} |
{status: 'loading'} |
{status: 'ready'; token: MobileQRLoginToken; timing: CodeTiming} |
{status: 'error'; forbidden: boolean};

const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;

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
async function cancelCode(code: UnusedCode): Promise<'cancelled' | 'inactive' | 'failed'> {
    try {
        const result = await Client4.revokeMobileQRLoginToken(code.value);
        return result.status === 'OK' ? 'cancelled' : 'failed';
    } catch (error) {
        // Sign-in and cancellation race for the same code. A conflict cannot
        // tell which one won, but the server can confirm the code is inactive.
        const response = error as ServerError;
        if (response?.status_code === HTTP_CONFLICT && response.server_error_id === 'api.user.mobile_qr_login.invalid_token.app_error') {
            return 'inactive';
        }
        return 'failed';
    }
}

function readClock() {
    return {wall: Date.now(), elapsed: performance.now()};
}

type CodeTiming = {
    clock: 'wall' | 'elapsed';
    scanUntil: number;
    cancelUntil?: number;
    totalSeconds: number;
};

function codeTiming(token: MobileQRLoginToken, startedAt: number, receivedAt: ReturnType<typeof readClock>): CodeTiming {
    const lifetime = token.expires_in;
    if (typeof lifetime !== 'number' || !Number.isFinite(lifetime) || lifetime <= 0) {
        return {
            clock: 'wall',
            scanUntil: token.expires_at,
            totalSeconds: Math.max(1, secondsUntil(token.expires_at, receivedAt.wall)),
        };
    }

    // Issuance happens between request and response. Stop displaying the QR at
    // the earliest possible expiry. Allow cancellation through the latest one.
    const duration = lifetime * 1000;
    return {
        clock: 'elapsed',
        scanUntil: startedAt + duration,
        cancelUntil: token.can_revoke ? receivedAt.elapsed + duration : undefined,
        totalSeconds: Math.ceil(lifetime),
    };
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
    codeId?: string;
};

type RevokeStatus = 'pending' | 'done' | 'error';

type DeviceNoticeProps = {
    redeemed: MobileQRLoginRedeemed;
    current: boolean;
    revokeStatus?: RevokeStatus;
    onRevoke: () => void;
};

function DeviceNotice({redeemed, current, revokeStatus, onRevoke}: DeviceNoticeProps) {
    const statusId = useId();
    let variant = 'neither';
    if (redeemed.platform && redeemed.os && redeemed.platform !== redeemed.os) {
        variant = 'both';
    } else if (redeemed.platform) {
        variant = 'platform';
    } else if (redeemed.os) {
        variant = 'os';
    }

    return (
        <div
            role='group'
            aria-labelledby={statusId}
            className='MobileQRLoginModal__redeemed'
        >
            <p
                id={statusId}
                role='status'
                className='MobileQRLoginModal__status'
            >
                <FormattedMessage
                    id='mobile_qr_login_modal.signed_in'
                    defaultMessage='{variant, select, both {Signed in on {platform} ({os}) just now.} platform {Signed in on {platform} just now.} os {Signed in on {os} just now.} other {Signed in on a mobile device just now.}}'
                    values={{variant, platform: redeemed.platform, os: redeemed.os}}
                />
            </p>
            {!redeemed.codeId && (
                <p className='MobileQRLoginModal__instructions'>
                    <FormattedMessage
                        id='mobile_qr_login_modal.unknown_code'
                        defaultMessage='This phone may have used a code from another tab. Check the device before signing it out.'
                        description='A phone signed in on this workstation but an older server did not identify the code'
                    />
                </p>
            )}
            {redeemed.codeId && !current && (
                <p className='MobileQRLoginModal__instructions'>
                    <FormattedMessage
                        id='mobile_qr_login_modal.previous_code'
                        defaultMessage='This phone used an earlier code from this window.'
                        description='Sign-in with a code issued before the current code in this dialog'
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
                    onClick={onRevoke}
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

type RedeemedStageProps = {
    devices: MobileQRLoginRedeemed[];
    current?: MobileQRLoginRedeemed;
    hasCode: boolean;
    children?: React.ReactNode;
    onBackToCode?: () => void;
};

function RedeemedStage({devices, current, hasCode, children, onBackToCode}: RedeemedStageProps) {
    const dispatch = useDispatch();
    const currentUserId = useSelector(getCurrentUserId);
    const [revocations, setRevocations] = useState<Record<string, RevokeStatus>>({});

    const handleRevoke = async (sessionId: string) => {
        setRevocations((previous) => ({...previous, [sessionId]: 'pending'}));
        const result = await dispatch(revokeSession(currentUserId, sessionId));
        const status = 'error' in result && result.error ? 'error' : 'done';
        setRevocations((previous) => ({...previous, [sessionId]: status}));
    };

    return (
        <>
            {devices.map((device) => (
                <DeviceNotice
                    key={device.sessionId}
                    redeemed={device}
                    current={device === current}
                    revokeStatus={revocations[device.sessionId]}
                    onRevoke={() => handleRevoke(device.sessionId)}
                />
            ))}
            {onBackToCode && (
                <div className='MobileQRLoginModal__codeActions'>
                    {children}
                    <Button
                        type='button'
                        emphasis='secondary'
                        onClick={onBackToCode}
                        disabled={Object.values(revocations).includes('pending')}
                    >
                        {hasCode ? (
                            <FormattedMessage
                                id='mobile_qr_login_modal.back_to_code'
                                defaultMessage='Back to my code'
                                description='Return to the private sign-in dialog after a device notice without a matching code'
                            />
                        ) : (
                            <FormattedMessage
                                id='mobile_qr_login_modal.back_to_sign_in'
                                defaultMessage='Back to sign-in'
                                description='Return to mobile sign-in when there is no active code'
                            />
                        )}
                    </Button>
                </div>
            )}
        </>
    );
}

export default function MobileQRLoginModal({onExited, onHide}: Props) {
    const intl = useIntl();
    const dispatch = useDispatch();

    const [state, setState] = useState<State>({status: 'private'});
    const [concealed, setConcealed] = useState(false);
    const [issued, setIssued] = useState<CodeSource[]>([]);
    const [dismissed, setDismissed] = useState<string[]>([]);
    const [time, setTime] = useState(readClock);
    const requestId = useRef(0);
    const unusedCode = useRef<UnusedCode | null>(null);
    const [cancellation, setCancellation] = useState<'pending' | 'failed' | null>(null);

    // A phone may sign in before issuance finishes or its notification may
    // arrive after a replacement. Keep only public IDs for this dialog's codes.
    const redemptions = useSelector((globalState: GlobalState) => globalState.views.mobileQRLogin.redemptions);
    const source = issued[issued.length - 1];
    const devices = Object.values(redemptions).filter((event) => (
        source && event.sourceSessionId === source.sessionId &&
        !dismissed.includes(event.sessionId) &&
        (!event.codeId || issued.some((code) => code.sessionId === event.sourceSessionId && code.codeId === event.codeId))
    ));

    // Session-only notices from older servers cannot confirm a particular tab's code.
    const redeemed = devices.find((event) => event.codeId && event.codeId === source?.codeId);

    useEffect(() => {
        if (!redeemed || state.status !== 'ready' || state.token.code_id !== redeemed.codeId || state.token.session_id !== redeemed.sourceSessionId) {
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
        const result = await cancelCode(code);

        // A retry can race the original request after a history restore. Accept
        // a confirmation from either attempt, only for this outstanding code.
        if (unusedCode.current !== code) {
            return;
        }
        if (result === 'failed') {
            if (currentRequest === requestId.current) {
                setCancellation('failed');
            }
            return;
        }
        unusedCode.current = null;
        setState({status: result});
        setCancellation(null);
    };

    const generate = useCallback(async () => {
        discardUnusedCode();
        setCancellation(null);
        const currentRequest = ++requestId.current;
        const startedAt = performance.now();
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
        const receivedAt = readClock();
        const timing = codeTiming(token, startedAt, receivedAt);

        setIssued((previous) => [...previous, {sessionId: token.session_id, codeId: token.code_id}]);
        setTime(receivedAt);
        setState({status: 'ready', token, timing});
    }, [dispatch, discardUnusedCode]);

    useEffect(() => {
        // A personal code may still be valid when switching back from a presentation.
        const concealIfHidden = () => {
            if (document.hidden) {
                setConcealed(true);
            } else {
                setTime(readClock());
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

    const timing = state.status === 'ready' ? state.timing : undefined;
    const now = timing ? time[timing.clock] : 0;
    const scanEnded = Boolean(timing && now >= timing.scanUntil);
    const isExpired = timing?.cancelUntil === undefined ? scanEnded : now > timing.cancelUntil;

    useEffect(() => {
        if (state.status !== 'ready' || isExpired) {
            return undefined;
        }

        const interval = setInterval(() => setTime(readClock()), 1000);
        return () => clearInterval(interval);
    }, [state.status, timing, isExpired]);

    const generateButton = (label: React.ReactNode) => (
        <Button
            type='button'
            emphasis='secondary'
            onClick={generate}
        >
            {label}
        </Button>
    );

    // Revoking a phone session and cancelling a different, unused code
    // are independent, even if either request is slow or fails.
    const canCancel = !redeemed && state.status === 'ready' && !isExpired && state.token.can_revoke;
    const cancelButton = canCancel && (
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
    );
    const codeInactive = state.status === 'cancelled' || state.status === 'inactive';
    let cancellationMessage: React.ReactNode;
    if (codeInactive) {
        cancellationMessage = (
            <p role='status'>
                {state.status === 'cancelled' ? (
                    <FormattedMessage
                        id='mobile_qr_login_modal.cancelled'
                        defaultMessage='This code has been cancelled.'
                        description='Server confirmed that this one-time QR code cannot be used anymore'
                    />
                ) : (
                    <FormattedMessage
                        id='mobile_qr_login_modal.inactive'
                        defaultMessage='This code no longer works. If someone else may have used it, check your active sessions.'
                        description='The code expired, was cancelled earlier, or has already signed in a phone'
                    />
                )}
            </p>
        );
    } else if (cancellation && !isExpired) {
        cancellationMessage = cancellation === 'pending' ? (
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
    }

    const showGate = state.status === 'private' || (state.status === 'ready' && concealed && !scanEnded);
    let stage: React.ReactNode;
    if (cancellationMessage) {
        stage = (
            <>
                {cancellationMessage}
                {codeInactive && generateButton(
                    <FormattedMessage
                        id='mobile_qr_login_modal.generate_new'
                        defaultMessage='Generate new code'
                    />,
                )}
            </>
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
                            setTime(readClock());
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
    } else if (scanEnded) {
        stage = (
            <>
                <p
                    role='status'
                    className='MobileQRLoginModal__status'
                >
                    {isExpired ? (
                        <FormattedMessage
                            id='mobile_qr_login_modal.expired'
                            defaultMessage='This code has expired.'
                        />
                    ) : (
                        <FormattedMessage
                            id='mobile_qr_login_modal.hidden'
                            defaultMessage='This hidden code may still work. To get a new code, cancel this one or wait for it to expire.'
                            description='Scanning ended before the latest possible server expiry'
                        />
                    )}
                </p>
                {isExpired && generateButton(
                    <FormattedMessage
                        id='mobile_qr_login_modal.generate_new'
                        defaultMessage='Generate new code'
                    />,
                )}
            </>
        );
    } else if (state.status === 'ready') {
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

    const backToCode = redeemed ? undefined : () => {
        setDismissed((previous) => [...previous, ...devices.map((device) => device.sessionId)]);
        setConcealed(true);
        setTime(readClock());
    };

    const doneButton = devices.length > 0 && (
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
                {devices.length > 0 ? (
                    <RedeemedStage
                        devices={devices}
                        current={redeemed}
                        hasCode={state.status === 'ready' && !isExpired}
                        onBackToCode={backToCode}
                    >
                        {cancellationMessage || (canCancel && (
                            <p className='MobileQRLoginModal__instructions'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.current_code'
                                    defaultMessage='Your code in this window is hidden. It may still work.'
                                    description='A separate code can still be cancelled while reviewing a phone sign-in'
                                />
                            </p>
                        ))}
                        {cancelButton}
                    </RedeemedStage>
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
                        {state.status === 'ready' && !scanEnded && !concealed && (
                            <p className='MobileQRLoginModal__instructions'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.instructions'
                                    defaultMessage='Scan with your own phone. This code works once and is valid for up to {seconds, plural, one {# second} other {# seconds}}.'
                                    description='How to use a personal, time-limited sign-in QR code'
                                    values={{seconds: state.timing.totalSeconds}}
                                />
                            </p>
                        )}
                        <div className={showGate || codeInactive ? 'MobileQRLoginModal__gate' : 'MobileQRLoginModal__stage'}>
                            {stage}
                        </div>
                        {timing && !scanEnded && !cancellation && (
                            <p className='MobileQRLoginModal__countdown'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.countdown'
                                    defaultMessage='Scan within {time}'
                                    values={{time: formatCountdown(secondsUntil(timing.scanUntil, now))}}
                                />
                            </p>
                        )}
                        {cancelButton}
                    </>
                )}
            </div>
        </GenericModal>
    );
}
