// Copyright (c) 2016-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useState, useCallback, useEffect, useRef} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';

import {MODAL_TRANSITION_TIMEOUT, URLValidationStatus} from 'common/utils/constants';
import {isMobileQRLoginLink} from 'common/utils/mobileQRLogin';
import Header from 'renderer/components/Header';
import BackgroundImage from 'renderer/components/Images/background';
import ServerImage from 'renderer/components/Images/server';
import Input, {STATUS, SIZE} from 'renderer/components/Input';
import SaveButton from 'renderer/components/SaveButton/SaveButton';

import type {UniqueServer} from 'types/config';

import 'renderer/css/components/Button.scss';
import './ConfigureServer.scss';
import 'renderer/components/LoadingScreen/LoadingScreen.scss';

type ConfigureServerProps = {
    server?: UniqueServer;
    prefillURL?: string;
    mobileView?: boolean;
    messageTitle?: string;
    messageSubtitle?: string;
    cardTitle?: string;
    alternateLinkMessage?: string;
    alternateLinkText?: string;
    alternateLinkURL?: string;
    onConnect: (data: UniqueServer) => void;
};

function ConfigureServer({
    server,
    prefillURL,
    mobileView,
    messageTitle,
    messageSubtitle,
    cardTitle,
    alternateLinkMessage,
    alternateLinkText,
    alternateLinkURL,
    onConnect,
}: ConfigureServerProps) {
    const {formatMessage} = useIntl();

    const {
        name: prevName,
        url: prevURL,
        id,
    } = server || {};

    const mounted = useRef(false);
    const [transition, setTransition] = useState<'inFromRight' | 'outToLeft'>();
    const [name, setName] = useState(prevName ?? '');
    const initialURL = prevURL ?? prefillURL ?? '';
    const [url, setUrl] = useState(isMobileQRLoginLink(initialURL) ? '' : initialURL);
    const [nameError, setNameError] = useState('');
    const mobileLoginWarning = {
        type: STATUS.ERROR,
        value: formatMessage({
            id: 'renderer.components.configureServer.url.mobileLogin',
            defaultMessage: 'This link signs you in on your phone. Keep it private and paste the server address instead.',
        }),
    };
    const [urlError, setURLError] = useState<{type: STATUS; value: string} | undefined>(isMobileQRLoginLink(initialURL) ? mobileLoginWarning : undefined);
    const [showContent, setShowContent] = useState(false);
    const [waiting, setWaiting] = useState(false);
    const [isMagicLink, setIsMagicLink] = useState(false);

    const [validating, setValidating] = useState(false);
    const validationRequest = useRef(0);
    const validationTimeout = useRef<NodeJS.Timeout>();

    const canSave = name.trim() && url.trim() && !nameError && !validating && urlError && urlError.type !== STATUS.ERROR;

    useEffect(() => {
        setTransition('inFromRight');
        setShowContent(true);
        mounted.current = true;

        if (url) {
            fetchValidationResult(url);
        }

        return () => {
            mounted.current = false;
            clearTimeout(validationTimeout.current as unknown as number);
        };
    }, []);

    useEffect(() => {
        if (url && isMagicLink) {
            connect();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isMagicLink, url]);

    const fetchValidationResult = (urlToValidate: string) => {
        setValidating(true);
        setURLError({
            type: STATUS.INFO,
            value: formatMessage({id: 'renderer.components.configureServer.url.validating', defaultMessage: 'Checking address…'}),
        });
        const requestId = ++validationRequest.current;
        validateURL(urlToValidate).then(({validatedURL, serverName, message, status}) => {
            if (!mounted.current || requestId !== validationRequest.current) {
                return;
            }
            if (validatedURL) {
                setUrl(validatedURL);
            }
            if (serverName) {
                setName((prev) => {
                    return prev.length ? prev : serverName;
                });
            }
            if (message) {
                setTransition(undefined);
                setURLError(message);
            }
            setValidating(false);

            if (status === URLValidationStatus.MagicLink) {
                setIsMagicLink(true);
            }
        }).catch(() => {
            if (mounted.current && requestId === validationRequest.current) {
                setValidating(false);
                setURLError({
                    type: STATUS.ERROR,
                    value: formatMessage({
                        id: 'renderer.components.configureServer.url.failed',
                        defaultMessage: 'Cannot check this address. Check your connection and enter it again.',
                    }),
                });
            }
        });
    };

    const validateName = () => {
        const newName = name.trim();

        if (!newName) {
            return formatMessage({
                id: 'renderer.components.newServerModal.error.nameRequired',
                defaultMessage: 'Name is required.',
            });
        }

        return '';
    };

    const validateURL = async (url: string) => {
        let message;
        const validationResult = await window.desktop.validateServerURL(url);

        if (validationResult?.status === URLValidationStatus.Missing) {
            message = {
                type: STATUS.ERROR,
                value: formatMessage({
                    id: 'renderer.components.newServerModal.error.urlRequired',
                    defaultMessage: 'URL is required.',
                }),
            };
        }

        if (validationResult?.status === URLValidationStatus.URLExists) {
            message = {
                type: STATUS.ERROR,
                value: formatMessage({
                    id: 'renderer.components.newServerModal.error.serverUrlExists',
                    defaultMessage: 'A server named {serverName} with the same Site URL already exists.',
                }, {serverName: validationResult.existingServerName}),
            };
        }

        if (validationResult?.status === URLValidationStatus.Invalid) {
            message = {
                type: STATUS.ERROR,
                value: formatMessage({
                    id: 'renderer.components.newServerModal.error.urlIncorrectFormatting',
                    defaultMessage: 'URL is not formatted correctly.',
                }),
            };
        }

        if (validationResult?.status === URLValidationStatus.MobileQRLogin) {
            message = mobileLoginWarning;
        }

        if (validationResult?.status === URLValidationStatus.Insecure) {
            message = {
                type: STATUS.WARNING,
                value: formatMessage({id: 'renderer.components.configureServer.url.insecure', defaultMessage: 'This connection uses HTTP. Ask your administrator for an HTTPS address.'}),
            };
        }

        if (validationResult?.status === URLValidationStatus.NotMattermost) {
            message = {
                type: STATUS.WARNING,
                value: formatMessage({id: 'renderer.components.configureServer.url.notMattermost', defaultMessage: 'Cannot find Bettermost at this address. Check the address and your connection.'}),
            };
        }

        if (validationResult?.status === URLValidationStatus.URLNotMatched) {
            message = {
                type: STATUS.WARNING,
                value: formatMessage({id: 'renderer.components.configureServer.url.urlNotMatched', defaultMessage: 'The server returned a different address (version {serverVersion}). Check with your administrator.'}, {serverVersion: validationResult.serverVersion}),
            };
        }

        if (validationResult?.status === URLValidationStatus.URLUpdated) {
            message = {
                type: STATUS.INFO,
                value: formatMessage({id: 'renderer.components.configureServer.url.urlUpdated', defaultMessage: 'Address updated to the one set by the server (version {serverVersion}).'}, {serverVersion: validationResult.serverVersion}),
            };
        }

        if (validationResult?.status === URLValidationStatus.BasicAuthRequired) {
            message = {
                type: STATUS.WARNING,
                value: formatMessage({id: 'renderer.components.configureServer.error.basicAuthRequired', defaultMessage: 'This server requires basic authentication. You will be prompted to enter your username and password when you connect to the server.'}),
            };
        }

        if (validationResult?.status === URLValidationStatus.PreAuthRequired) {
            message = {
                type: STATUS.WARNING,
                value: formatMessage({id: 'renderer.components.configureServer.error.preAuthRequired', defaultMessage: 'The server will ask for an access password when you connect.'}),
            };
        }

        if (validationResult?.status === URLValidationStatus.ClientCertRequired) {
            message = {
                type: STATUS.WARNING,
                value: formatMessage({id: 'renderer.components.configureServer.error.clientCertRequired', defaultMessage: 'This server requires that you select a certificate. You will be prompted to select a certificate when you connect to the server.'}),
            };
        }

        if (validationResult?.status === URLValidationStatus.OK || validationResult?.status === URLValidationStatus.MagicLink) {
            message = {
                type: STATUS.SUCCESS,
                value: formatMessage({id: 'renderer.components.configureServer.url.ok', defaultMessage: 'Bettermost found (version {serverVersion}).'}, {serverVersion: validationResult.serverVersion}),
            };
        }

        return {
            validatedURL: validationResult.validatedURL,
            serverName: validationResult.serverName,
            message,
            status: validationResult.status,
        };
    };

    const handleNameOnChange = ({target: {value}}: React.ChangeEvent<HTMLInputElement>) => {
        setName(value);

        if (nameError) {
            setNameError('');
        }
    };

    const handleURLOnChange = ({target: {value}}: React.ChangeEvent<HTMLInputElement>) => {
        validationRequest.current++;
        setIsMagicLink(false);
        clearTimeout(validationTimeout.current as unknown as number);
        setValidating(false);
        if (isMobileQRLoginLink(value)) {
            setUrl('');
            setURLError(mobileLoginWarning);
            return;
        }

        setUrl(value);
        setURLError(undefined);
        validationTimeout.current = setTimeout(() => {
            if (!mounted.current) {
                return;
            }
            fetchValidationResult(value.trim());
        }, 1000);
    };

    const handleOnSaveButtonClick = (e: React.MouseEvent) => {
        submit(e);
    };

    const handleOnCardEnterKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            submit(e);
        }
    };

    const connect = () => {
        if (!canSave || waiting) {
            return;
        }

        setWaiting(true);

        const nameError = validateName();

        if (nameError) {
            setTransition(undefined);
            setNameError(nameError);
            setWaiting(false);
            return;
        }

        setTransition('outToLeft');
        setTimeout(() => {
            onConnect({
                url,
                name: name.trim(),
                id,
            });
        }, MODAL_TRANSITION_TIMEOUT);
    };

    const submit = async (e: React.MouseEvent | React.KeyboardEvent) => {
        e.preventDefault();

        connect();
    };

    const getAlternateLink = useCallback(() => {
        if (!alternateLinkURL || !alternateLinkMessage || !alternateLinkText) {
            return undefined;
        }

        return (
            <div className={classNames('alternate-link', transition)}>
                <span className='alternate-link__message'>
                    {alternateLinkMessage}
                </span>
                <a
                    className={classNames(
                        'link-button link-small-button alternate-link__link',
                    )}
                    href={alternateLinkURL}
                    target='_blank'
                    rel='noopener noreferrer'
                >
                    {alternateLinkText}
                </a>
            </div>
        );
    }, [transition, alternateLinkURL, alternateLinkMessage, alternateLinkText]);

    const addressLabel = formatMessage({id: 'renderer.components.configureServer.url.placeholder', defaultMessage: 'Server address'});
    const nameLabel = formatMessage({id: 'renderer.components.configureServer.name.placeholder', defaultMessage: 'Server name'});

    return (
        <div
            className='LoadingScreen ConfigureServer'
        >
            <BackgroundImage/>
            <Header
                alternateLink={mobileView ? getAlternateLink() : undefined}
            />
            {showContent && (
                <div className='ConfigureServer__body'>
                    {!mobileView && getAlternateLink()}
                    <div className='ConfigureServer__content'>
                        <div className={classNames('ConfigureServer__message', transition)}>
                            <div className='ConfigureServer__message-img'>
                                <ServerImage/>
                            </div>
                            <h1 className='ConfigureServer__message-title'>
                                {messageTitle || (
                                    <FormattedMessage
                                        id='renderer.components.configureServer.title'
                                        defaultMessage='Connect to your team'
                                    />
                                )}
                            </h1>
                            <p className='ConfigureServer__message-subtitle'>
                                {messageSubtitle || (
                                    <FormattedMessage
                                        id='renderer.components.configureServer.subtitle'
                                        defaultMessage='Ask a colleague to open their profile in Bettermost and choose “Copy server address”. You can also get the address from your administrator.'
                                    />
                                )}
                            </p>
                        </div>
                        <div className={classNames('ConfigureServer__card', transition, {'with-error': nameError || urlError?.type === STATUS.ERROR})}>
                            <div
                                className='ConfigureServer__card-content'
                                onKeyDown={handleOnCardEnterKeyDown}
                            >
                                <p className='ConfigureServer__card-title'>
                                    {cardTitle || formatMessage({id: 'renderer.components.configureServer.cardtitle', defaultMessage: 'Server details'})}
                                </p>
                                <div className='ConfigureServer__card-form'>
                                    <Input
                                        name='url'
                                        autoFocus={true}
                                        autoComplete='off'
                                        spellCheck={false}
                                        label={addressLabel}
                                        aria-label={addressLabel}
                                        aria-describedby='customMessage_url'
                                        aria-invalid={urlError?.type === STATUS.ERROR}
                                        className='ConfigureServer__card-form-input'
                                        type='text'
                                        inputSize={SIZE.LARGE}
                                        value={url}
                                        onChange={handleURLOnChange}
                                        customMessage={urlError ?? ({
                                            type: STATUS.INFO,
                                            value: formatMessage({id: 'renderer.components.configureServer.url.info', defaultMessage: 'Paste the server address your team uses.'}),
                                        })}
                                        placeholder='https://chat.example.com'
                                        disabled={waiting}
                                    />
                                    <Input
                                        name='name'
                                        className='ConfigureServer__card-form-input'
                                        containerClassName='ConfigureServer__card-form-input-container'
                                        type='text'
                                        inputSize={SIZE.LARGE}
                                        value={name}
                                        onChange={handleNameOnChange}
                                        customMessage={nameError ? ({
                                            type: STATUS.ERROR,
                                            value: nameError,
                                        }) : ({
                                            type: STATUS.INFO,
                                            value: formatMessage({id: 'renderer.components.configureServer.name.info', defaultMessage: 'Choose a name you will recognize in your server list.'}),
                                        })}
                                        placeholder={nameLabel}
                                        aria-label={nameLabel}
                                        aria-describedby='customMessage_name'
                                        aria-invalid={Boolean(nameError)}
                                        disabled={waiting}
                                    />
                                    <SaveButton
                                        id='connectConfigureServer'
                                        extraClasses='ConfigureServer__card-form-button'
                                        saving={waiting}
                                        onClick={handleOnSaveButtonClick}
                                        defaultMessage={formatMessage({id: 'renderer.components.configureServer.connect.default', defaultMessage: 'Connect'})}
                                        savingMessage={formatMessage({id: 'renderer.components.configureServer.connect.saving', defaultMessage: 'Connecting…'})}
                                        disabled={!canSave}
                                    />
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            )}
            <div className='ConfigureServer__footer'/>
        </div>
    );
}

export default ConfigureServer;
