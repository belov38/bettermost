// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback, useEffect, useEffectEvent, useId, useRef, useState} from 'react';
import {defineMessages, FormattedMessage, useIntl} from 'react-intl';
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

type LoginCode = {
    qr: string;
    value: string | null;
    scanUntil: number;
    expiresAt: number;
    totalSeconds: number;
};

type State = {status: 'loading'; reveal: boolean} |
{status: 'private' | 'error' | 'forbidden' | 'cancelled' | 'inactive'} |
{status: 'visible' | 'concealed' | 'cancelling' | 'unconfirmed' | 'waiting'; code: LoginCode};

const messages = defineMessages({
    loading: {
        id: 'mobile_qr_login_modal.loading',
        defaultMessage: 'Generating code…',
    },
    error: {
        id: 'mobile_qr_login_modal.error.generic',
        defaultMessage: "We couldn't generate a sign-in code. Try again.",
    },
    forbidden: {
        id: 'mobile_qr_login_modal.error.forbidden',
        defaultMessage: "You can't create a sign-in code from this session.",
    },
    cancelled: {
        id: 'mobile_qr_login_modal.cancelled',
        defaultMessage: 'This code has been cancelled.',
        description: 'Server confirmed that this one-time QR code cannot be used anymore',
    },
    inactive: {
        id: 'mobile_qr_login_modal.inactive',
        defaultMessage: 'This code no longer works. If someone else may have used it, check your active sessions.',
        description: 'The code expired, was cancelled earlier, or has already signed in a phone',
    },
    cancelling: {
        id: 'mobile_qr_login_modal.cancelling',
        defaultMessage: 'Cancelling code…',
        description: 'Removing a personal QR sign-in code on the server',
    },
    unconfirmed: {
        id: 'mobile_qr_login_modal.cancel_failed',
        defaultMessage: 'Cancellation could not be confirmed. The code may still work. Check your active sessions if someone else saw it.',
        description: 'Warning if a mobile QR code could not be invalidated',
    },
    expired: {
        id: 'mobile_qr_login_modal.expired',
        defaultMessage: 'This code has expired.',
    },
    hidden: {
        id: 'mobile_qr_login_modal.hidden',
        defaultMessage: 'This hidden code may still work. To get a new code, cancel this one or wait for it to expire.',
        description: 'Scanning ended before the latest possible server expiry',
    },
    waiting: {
        id: 'mobile_qr_login_modal.wait_for_expiry',
        defaultMessage: 'This code is hidden but may still work. Wait for it to expire before creating another.',
        description: 'A server without cancellation support may still accept the hidden code',
    },
});

const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;

function cancellationToken(token: MobileQRLoginToken) {
    if (!token.can_revoke) {
        return null;
    }
    try {
        return new URL(token.link).searchParams.get('t');
    } catch {
        return null;
    }
}

function loginCode(token: MobileQRLoginToken, started: number, received: number): LoginCode {
    // Keep one local clock. Issuance happens during the request, so stop
    // showing the QR at the earliest expiry and allow replacement after the latest.
    const seconds = token.expires_in;
    const relative = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0;
    const lifetime = relative ? seconds * 1000 : Math.max(0, token.expires_at - Date.now());
    return {
        qr: token.qr_code,
        value: cancellationToken(token),
        scanUntil: (relative ? started : received) + lifetime,

        // Relative lifetimes include the final millisecond on the server.
        expiresAt: received + lifetime + (relative ? 1 : 0),
        totalSeconds: Math.max(1, Math.ceil(lifetime / 1000)),
    };
}

// Never store the code in Redux, a URL, or an error message.
async function cancelCode(value: string): Promise<'cancelled' | 'inactive' | 'failed'> {
    try {
        const result = await Client4.revokeMobileQRLoginToken(value);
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
    const [issued, setIssued] = useState<CodeSource[]>([]);
    const [dismissed, setDismissed] = useState<string[]>([]);
    const [now, setNow] = useState(() => performance.now());
    const requestId = useRef(0);
    const outstanding = useRef<LoginCode | null>(null);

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
    const code = 'code' in state ? state.code : undefined;
    const currentCodeId = code || state.status === 'inactive' ? source?.codeId : undefined;
    const redeemed = devices.find((event) => event.codeId && event.codeId === currentCodeId);

    useEffect(() => {
        if (redeemed && outstanding.current === code) {
            outstanding.current = null;
        }
    }, [redeemed, code]);

    const discardUnusedCode = useCallback(() => {
        requestId.current += 1;
        const value = outstanding.current?.value;
        outstanding.current = null;
        if (value) {
            cancelCode(value);
        }
    }, []);

    const cancel = async (recovering = false) => {
        const active = outstanding.current;
        if (!active?.value) {
            return;
        }
        const attempt = ++requestId.current;
        setState({status: recovering ? 'unconfirmed' : 'cancelling', code: active});
        const result = await cancelCode(active.value);

        // A restored page can retry while the original request is still in flight.
        if (outstanding.current !== active) {
            return;
        }
        if (result === 'failed') {
            if (attempt === requestId.current) {
                setState({status: 'unconfirmed', code: active});
            }
            return;
        }
        outstanding.current = null;
        setState({status: result});
    };

    const generate = async () => {
        discardUnusedCode();
        const currentRequest = ++requestId.current;
        const started = performance.now();
        setState({status: 'loading', reveal: !document.hidden});

        const result = await dispatch(createMobileQRLoginToken());
        if (currentRequest !== requestId.current) {
            const value = result.data && cancellationToken(result.data);
            if (value) {
                cancelCode(value);
            }
            return;
        }
        if ('error' in result && result.error) {
            const error = result.error as ServerError;
            setState({status: error.status_code === HTTP_FORBIDDEN ? 'forbidden' : 'error'});
            return;
        }

        const token = result.data as MobileQRLoginToken;
        const received = performance.now();
        const active = loginCode(token, started, received);
        outstanding.current = active;
        setIssued((previous) => [...previous, {sessionId: token.session_id, codeId: token.code_id}]);
        setNow(received);
        setState((current) => ({
            status: current.status === 'loading' && current.reveal && !document.hidden ? 'visible' : 'concealed',
            code: active,
        }));
    };

    const conceal = () => {
        setState((current) => {
            if (current.status === 'loading') {
                return {status: 'loading', reveal: false};
            }
            return current.status === 'visible' ? {status: 'concealed', code: current.code} : current;
        });
    };

    const handlePageHide = useEffectEvent((event: PageTransitionEvent) => {
        const active = outstanding.current;
        if (!event.persisted || !active) {
            discardUnusedCode();
            if (active || state.status === 'loading') {
                setState({status: 'private'});
            }
            return;
        }

        // The page survives in the history cache. Keep the QR hidden and
        // preserve retry even if the browser never delivers the response.
        if (!active.value) {
            setState({status: 'waiting', code: active});
        } else if (state.status === 'cancelling' || state.status === 'unconfirmed') {
            setState({status: 'unconfirmed', code: active});
        } else {
            cancel(true);
        }
    });

    useEffect(() => {
        const refresh = () => (document.hidden ? conceal() : setNow(performance.now()));
        const pageHide = (event: PageTransitionEvent) => handlePageHide(event);
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('pagehide', pageHide);
        window.addEventListener('pageshow', refresh);
        return () => {
            discardUnusedCode();
            window.removeEventListener('pagehide', pageHide);
            window.removeEventListener('pageshow', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [discardUnusedCode]);

    const expired = Boolean(code && now >= code.expiresAt);
    useEffect(() => {
        if (!code || expired || redeemed) {
            return undefined;
        }
        const interval = setInterval(() => setNow(performance.now()), 1000);
        return () => clearInterval(interval);
    }, [code, expired, redeemed]);

    // Visibility and cancellation are mutually exclusive. Signing out a phone
    // stays independent so it cannot block cancellation of another code.
    let status: State['status'] | 'expired' | 'hidden' = state.status;
    if (expired) {
        status = 'expired';
    } else if (code && now >= code.scanUntil && (status === 'visible' || status === 'concealed')) {
        status = code.value ? 'hidden' : 'waiting';
    }

    const showGate = status === 'private' || status === 'concealed';
    const canReplace = status === 'expired' || status === 'cancelled' || status === 'inactive';
    const alert = status === 'unconfirmed' || status === 'error' || status === 'forbidden';
    const message = status !== 'private' && status !== 'visible' && status !== 'concealed' && (
        <p
            role={alert ? 'alert' : 'status'}
            className={alert ? 'MobileQRLoginModal__error' : 'MobileQRLoginModal__status'}
        >
            <FormattedMessage {...messages[status]}/>
        </p>
    );
    const cancelButton = !redeemed && code?.value && !expired && (
        <Button
            type='button'
            emphasis='secondary'
            onClick={() => cancel()}
            disabled={status === 'cancelling'}
        >
            <FormattedMessage
                id='mobile_qr_login_modal.cancel_code'
                defaultMessage='Cancel code'
                description='Immediately disable this unused QR sign-in code'
            />
        </Button>
    );

    let stage: React.ReactNode;
    if (showGate) {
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
                        if (code) {
                            setNow(performance.now());
                            setState({status: 'visible', code});
                        } else {
                            generate();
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
    } else if (status === 'visible' && code) {
        stage = (
            <img
                className='MobileQRLoginModal__qr'
                draggable={false}
                src={`data:image/png;base64,${code.qr}`}
                alt={intl.formatMessage({
                    id: 'mobile_qr_login_modal.qr_alt',
                    defaultMessage: 'QR code to sign in to the Bettermost mobile app',
                })}
            />
        );
    } else {
        stage = (
            <>
                {message}
                {(canReplace || status === 'error') && (
                    <Button
                        type='button'
                        emphasis='secondary'
                        onClick={generate}
                    >
                        {canReplace ? (
                            <FormattedMessage
                                id='mobile_qr_login_modal.generate_new'
                                defaultMessage='Generate new code'
                            />
                        ) : (
                            <FormattedMessage
                                id='mobile_qr_login_modal.retry'
                                defaultMessage='Try again'
                            />
                        )}
                    </Button>
                )}
            </>
        );
    }

    const handleDone = useCallback(() => {
        dispatch(closeModal(ModalIdentifiers.MOBILE_QR_LOGIN));
    }, [dispatch]);

    const backToCode = redeemed ? undefined : () => {
        setDismissed((previous) => [...previous, ...devices.map((device) => device.sessionId)]);
        conceal();
        setNow(performance.now());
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
                        hasCode={Boolean(code && !expired)}
                        onBackToCode={backToCode}
                    >
                        {message || (cancelButton && (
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
                        {status === 'visible' && code && (
                            <p className='MobileQRLoginModal__instructions'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.instructions'
                                    defaultMessage='Scan with your own phone. This code works once and is valid for up to {seconds, plural, one {# second} other {# seconds}}.'
                                    description='How to use a personal, time-limited sign-in QR code'
                                    values={{seconds: code.totalSeconds}}
                                />
                            </p>
                        )}
                        <div className={status === 'visible' ? 'MobileQRLoginModal__stage' : 'MobileQRLoginModal__gate'}>
                            {stage}
                        </div>
                        {status === 'visible' && code && (
                            <p className='MobileQRLoginModal__countdown'>
                                <FormattedMessage
                                    id='mobile_qr_login_modal.countdown'
                                    defaultMessage='Scan within {time}'
                                    values={{time: formatCountdown(secondsUntil(code.scanUntil, now))}}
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
