// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import classNames from 'classnames';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {FormattedMessage, useIntl} from 'react-intl';
import {useSelector} from 'react-redux';

import {CheckIcon, CodeTagsIcon, DownloadOutlineIcon, LinkVariantIcon} from '@mattermost/compass-icons/components';
import {Button} from '@mattermost/compass-ui/components/button';
import {Icon} from '@mattermost/compass-ui/components/icon';
import {GenericModal} from '@mattermost/components';

import {Client4} from 'mattermost-redux/client';
import {getConfig} from 'mattermost-redux/selectors/entities/general';

import './server_qr_modal.scss';

export type ServerQRMode = 'landing' | 'app';
export type ServerQRScope = 'server' | 'team';

export type Props = {
    onExited?: () => void;
    onHide?: () => void;
    teamId?: string;
    teamDisplayName?: string;
    inviteUrl?: string;
    initialScope?: ServerQRScope;
    isStacked?: boolean;
};

function escapeHtmlAttr(value: string): string {
    return value.
        replace(/&/g, '&amp;').
        replace(/"/g, '&quot;').
        replace(/</g, '&lt;').
        replace(/>/g, '&gt;');
}

export function buildServerOnboardingUrls(siteURL: string): {
    normalizedSiteUrl: string;
    landingUrl: string;
    appUrl: string;
} | null {
    const trimmed = siteURL.trim();
    if (!trimmed) {
        return null;
    }

    // Reject explicit userinfo in the authority (including empty userinfo like https://@host)
    // to match server-side url.Parse(siteURL).User != nil validation.
    if ((/^https?:\/\/[^/?#]*@/i).test(trimmed)) {
        return null;
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        if (!parsed.host) {
            return null;
        }
        if (parsed.username || parsed.password) {
            return null;
        }
        const trimmedPath = parsed.pathname.replace(/\/+$/, '');
        const normalizedSiteUrl = `${parsed.protocol}//${parsed.host}${trimmedPath}`;
        return {
            normalizedSiteUrl,
            landingUrl: `${normalizedSiteUrl}/landing`,
            appUrl: `bettermost://${parsed.host}${trimmedPath}`,
        };
    } catch {
        return null;
    }
}

export function buildCanonicalTeamInviteUrl(siteURL: string, inviteId: string): string | null {
    const urls = buildServerOnboardingUrls(siteURL);
    const trimmedId = inviteId.trim();
    if (!urls || !trimmedId) {
        return null;
    }
    return `${urls.normalizedSiteUrl}/signup_user_complete/?id=${encodeURIComponent(trimmedId)}`;
}

export function buildServerQREmbedHtml(siteURL: string, mode: ServerQRMode, altText: string): string {
    const urls = buildServerOnboardingUrls(siteURL);
    if (!urls) {
        return '';
    }
    const href = mode === 'app' ? urls.appUrl : urls.landingUrl;
    const imgSrc = mode === 'app' ? `${urls.normalizedSiteUrl}/api/v4/server_qr?mode=app` : `${urls.normalizedSiteUrl}/api/v4/server_qr`;
    return `<a href="${escapeHtmlAttr(href)}"><img src="${escapeHtmlAttr(imgSrc)}" alt="${escapeHtmlAttr(altText)}" width="200" height="200" /></a>`;
}

const COPY_CONFIRM_TIMEOUT_MS = 4000;

async function writeTextToClipboard(text: string): Promise<boolean> {
    if (navigator.clipboard) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            return false;
        }
    }

    const textField = document.createElement('textarea');
    textField.value = text;
    textField.style.position = 'fixed';
    textField.style.opacity = '0';
    document.body.appendChild(textField);
    textField.select();

    let success = false;
    try {
        success = document.execCommand('copy');
    } catch {
        success = false;
    }
    textField.remove();
    return success;
}

function useScopedCopy(value: string) {
    const [copiedValue, setCopiedValue] = useState<string | null>(null);
    const [failedValue, setFailedValue] = useState<string | null>(null);
    const requestIdRef = useRef(0);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        requestIdRef.current += 1;
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        setCopiedValue(null);
        setFailedValue(null);
        return () => {
            requestIdRef.current += 1;
            if (timerRef.current) {
                clearTimeout(timerRef.current);
                timerRef.current = null;
            }
        };
    }, [value]);

    const copy = useCallback(async () => {
        if (!value) {
            return;
        }

        const requestId = ++requestIdRef.current;
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        setCopiedValue(null);

        const ok = await writeTextToClipboard(value);
        if (requestId !== requestIdRef.current) {
            return;
        }

        if (ok) {
            setFailedValue(null);
            setCopiedValue(value);
            timerRef.current = setTimeout(() => {
                setCopiedValue((prev) => (prev === value ? null : prev));
                timerRef.current = null;
            }, COPY_CONFIRM_TIMEOUT_MS);
        } else {
            setCopiedValue(null);
            setFailedValue(value);
        }
    }, [value]);

    return {
        copied: Boolean(value) && copiedValue === value,
        failed: Boolean(value) && failedValue === value,
        copy,
    };
}

export default function ServerQRModal({
    onExited,
    onHide,
    teamId,
    teamDisplayName,
    inviteUrl,
    initialScope,
    isStacked = false,
}: Props) {
    const intl = useIntl();
    const config = useSelector(getConfig);
    const siteURL = config.SiteURL?.trim() ?? '';
    const siteName = config.SiteName?.trim() || 'Bettermost';

    const hasTeamInvite = Boolean(teamId && inviteUrl);
    const [scope, setScope] = useState<ServerQRScope>(initialScope ?? (hasTeamInvite ? 'team' : 'server'));
    const [mode, setMode] = useState<ServerQRMode>('landing');
    const [imageError, setImageError] = useState(false);
    const teamTabRef = useRef<HTMLButtonElement>(null);
    const serverTabRef = useRef<HTMLButtonElement>(null);

    const urls = useMemo(() => buildServerOnboardingUrls(siteURL), [siteURL]);

    const activeScope: ServerQRScope = hasTeamInvite ? scope : 'server';
    const activeLink = useMemo(() => {
        if (activeScope === 'team' && inviteUrl) {
            return inviteUrl;
        }
        if (!urls) {
            return '';
        }
        return mode === 'app' ? urls.appUrl : urls.landingUrl;
    }, [activeScope, inviteUrl, urls, mode]);

    const qrImageSrc = useMemo(() => {
        if (activeScope === 'team' && teamId) {
            return Client4.getTeamInviteQRUrl(teamId, 'png');
        }
        return Client4.getServerQRUrl(mode, 'png');
    }, [activeScope, teamId, mode]);

    const embedAlt = intl.formatMessage(
        {
            id: 'server_qr_modal.embed_alt',
            defaultMessage: 'Join {siteName}',
        },
        {siteName},
    );

    const embedHtml = useMemo(() => {
        if (activeScope !== 'server') {
            return '';
        }
        return buildServerQREmbedHtml(siteURL, mode, embedAlt);
    }, [activeScope, siteURL, mode, embedAlt]);

    const linkCopy = useScopedCopy(activeLink);
    const embedCopy = useScopedCopy(embedHtml);

    const isLinkCopied = linkCopy.copied;
    const isEmbedCopied = embedCopy.copied;
    const isLinkCopyError = linkCopy.failed;
    const isEmbedCopyError = embedCopy.failed;
    const hasCopyError = isLinkCopyError || isEmbedCopyError;

    const downloadFilename = activeScope === 'team' ? 'team-invite-qr.png' : `server-qr-${mode}.png`;

    const handleScopeChange = (nextScope: ServerQRScope) => {
        setScope(nextScope);
        setImageError(false);
    };

    const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
        let nextScope: ServerQRScope | null = null;
        switch (event.key) {
        case 'ArrowRight':
        case 'ArrowLeft':
            nextScope = activeScope === 'team' ? 'server' : 'team';
            break;
        case 'Home':
            nextScope = 'team';
            break;
        case 'End':
            nextScope = 'server';
            break;
        default:
            return;
        }

        event.preventDefault();
        handleScopeChange(nextScope);
        if (nextScope === 'team') {
            teamTabRef.current?.focus();
        } else {
            serverTabRef.current?.focus();
        }
    };

    const handleModeChange = (nextMode: ServerQRMode) => {
        setMode(nextMode);
        setImageError(false);
    };

    const landingModeLabel = intl.formatMessage({
        id: 'server_qr_modal.mode.landing',
        defaultMessage: 'Universal link (recommended for landing pages & email)',
    });

    const appModeLabel = intl.formatMessage({
        id: 'server_qr_modal.mode.app',
        defaultMessage: 'Direct app link',
    });

    const modalTitle = activeScope === 'team' && teamDisplayName ? (
        intl.formatMessage(
            {
                id: 'server_qr_modal.title.team',
                defaultMessage: 'Invite QR code for {teamName}',
            },
            {teamName: teamDisplayName},
        )
    ) : (
        intl.formatMessage({
            id: 'server_qr_modal.title',
            defaultMessage: 'Share server QR code',
        })
    );

    const activeTabId = activeScope === 'team' ? 'server-qr-tab-team' : 'server-qr-tab-server';

    return (
        <GenericModal
            id='serverQRModal'
            className='ServerQRModal'
            compassDesign={true}
            isStacked={isStacked}
            modalHeaderText={modalTitle}
            onHide={onHide}
            onExited={onExited}
        >
            <div className='ServerQRModal__body'>
                {hasTeamInvite && (
                    <div
                        className='ServerQRModal__tabs'
                        role='tablist'
                        aria-label={intl.formatMessage({
                            id: 'server_qr_modal.tabs.aria_label',
                            defaultMessage: 'QR code type',
                        })}
                    >
                        <button
                            ref={teamTabRef}
                            id='server-qr-tab-team'
                            type='button'
                            role='tab'
                            aria-selected={activeScope === 'team'}
                            aria-controls='server-qr-panel'
                            tabIndex={activeScope === 'team' ? 0 : -1}
                            className={classNames('ServerQRModal__tab', {'ServerQRModal__tab--active': activeScope === 'team'})}
                            onClick={() => handleScopeChange('team')}
                            onKeyDown={handleTabKeyDown}
                        >
                            <FormattedMessage
                                id='server_qr_modal.tab.team_invite'
                                defaultMessage='Team invite QR'
                            />
                        </button>
                        <button
                            ref={serverTabRef}
                            id='server-qr-tab-server'
                            type='button'
                            role='tab'
                            aria-selected={activeScope === 'server'}
                            aria-controls='server-qr-panel'
                            tabIndex={activeScope === 'server' ? 0 : -1}
                            className={classNames('ServerQRModal__tab', {'ServerQRModal__tab--active': activeScope === 'server'})}
                            onClick={() => handleScopeChange('server')}
                            onKeyDown={handleTabKeyDown}
                        >
                            <FormattedMessage
                                id='server_qr_modal.tab.server'
                                defaultMessage='Server QR'
                            />
                        </button>
                    </div>
                )}

                <div
                    id={hasTeamInvite ? 'server-qr-panel' : undefined}
                    role={hasTeamInvite ? 'tabpanel' : undefined}
                    aria-labelledby={hasTeamInvite ? activeTabId : undefined}
                    className='ServerQRModal__panel'
                >
                    <p className='ServerQRModal__instructions'>
                        {activeScope === 'team' ? (
                            <FormattedMessage
                                id='server_qr_modal.instructions.team'
                                defaultMessage='Scan this code with a phone camera to join {teamName} without typing the server URL.'
                                values={{teamName: teamDisplayName || siteName}}
                            />
                        ) : (
                            <FormattedMessage
                                id='server_qr_modal.instructions.server'
                                defaultMessage='Anyone can scan this reusable QR code to add this server in Bettermost without typing the URL. It does not sign them in to your account.'
                            />
                        )}
                    </p>

                    {urls ? (
                        <>
                            {activeScope === 'server' && (
                                <div
                                    className='ServerQRModal__modeGroup'
                                    role='radiogroup'
                                    aria-label={intl.formatMessage({
                                        id: 'server_qr_modal.mode.aria_label',
                                        defaultMessage: 'QR code link format',
                                    })}
                                >
                                    <label
                                        htmlFor='serverQrModeLanding'
                                        className={classNames('ServerQRModal__modeOption', {
                                            'ServerQRModal__modeOption--active': mode === 'landing',
                                        })}
                                    >
                                        <input
                                            id='serverQrModeLanding'
                                            type='radio'
                                            name='serverQrMode'
                                            value='landing'
                                            checked={mode === 'landing'}
                                            onChange={() => handleModeChange('landing')}
                                        />
                                        <span className='ServerQRModal__modeText'>
                                            {landingModeLabel}
                                            <span className='ServerQRModal__modeHint'>{urls.landingUrl}</span>
                                        </span>
                                    </label>
                                    <label
                                        htmlFor='serverQrModeApp'
                                        className={classNames('ServerQRModal__modeOption', {
                                            'ServerQRModal__modeOption--active': mode === 'app',
                                        })}
                                    >
                                        <input
                                            id='serverQrModeApp'
                                            type='radio'
                                            name='serverQrMode'
                                            value='app'
                                            checked={mode === 'app'}
                                            onChange={() => handleModeChange('app')}
                                        />
                                        <span className='ServerQRModal__modeText'>
                                            {appModeLabel}
                                            <span className='ServerQRModal__modeHint'>{urls.appUrl}</span>
                                        </span>
                                    </label>
                                </div>
                            )}

                            <div className='ServerQRModal__stage'>
                                {imageError ? (
                                    <p
                                        role='alert'
                                        className='ServerQRModal__error'
                                    >
                                        <FormattedMessage
                                            id='server_qr_modal.error.load_failed'
                                            defaultMessage="We couldn't load the QR code image."
                                        />
                                    </p>
                                ) : (
                                    <img
                                        key={qrImageSrc}
                                        className='ServerQRModal__qr'
                                        src={qrImageSrc}
                                        alt={activeScope === 'team' ? intl.formatMessage({
                                            id: 'server_qr_modal.qr_alt.team',
                                            defaultMessage: 'QR code to join this team',
                                        }) : intl.formatMessage({
                                            id: 'server_qr_modal.qr_alt.server',
                                            defaultMessage: 'QR code to add this Bettermost server',
                                        })}
                                        onError={() => setImageError(true)}
                                    />
                                )}
                            </div>

                            {activeLink && (
                                <div
                                    className='ServerQRModal__urlPreview'
                                    data-testid='ServerQRModal__urlPreview'
                                >
                                    {activeLink}
                                </div>
                            )}

                            <div className='ServerQRModal__actions'>
                                <Button
                                    type='button'
                                    emphasis='secondary'
                                    onClick={linkCopy.copy}
                                    disabled={!activeLink}
                                    data-testid='ServerQRModal__copyLink'
                                    leadingIcon={(
                                        <Icon
                                            glyph={isLinkCopied ? <CheckIcon/> : <LinkVariantIcon/>}
                                        />
                                    )}
                                >
                                    {isLinkCopied ? (
                                        <FormattedMessage
                                            id='server_qr_modal.copied_link'
                                            defaultMessage='Copied'
                                        />
                                    ) : (
                                        <FormattedMessage
                                            id='server_qr_modal.copy_link'
                                            defaultMessage='Copy link'
                                        />
                                    )}
                                </Button>

                                <Button
                                    asChild={true}
                                    emphasis='secondary'
                                    leadingIcon={(
                                        <Icon glyph={<DownloadOutlineIcon/>}/>
                                    )}
                                >
                                    <a
                                        href={qrImageSrc}
                                        download={downloadFilename}
                                        data-testid='ServerQRModal__downloadPng'
                                    >
                                        <FormattedMessage
                                            id='server_qr_modal.download_png'
                                            defaultMessage='Download PNG'
                                        />
                                    </a>
                                </Button>

                                {activeScope === 'server' && (
                                    <Button
                                        type='button'
                                        emphasis='secondary'
                                        onClick={embedCopy.copy}
                                        disabled={!embedHtml}
                                        data-testid='ServerQRModal__copyEmbed'
                                        leadingIcon={(
                                            <Icon
                                                glyph={isEmbedCopied ? <CheckIcon/> : <CodeTagsIcon/>}
                                            />
                                        )}
                                    >
                                        {isEmbedCopied ? (
                                            <FormattedMessage
                                                id='server_qr_modal.copied_embed'
                                                defaultMessage='Copied HTML'
                                            />
                                        ) : (
                                            <FormattedMessage
                                                id='server_qr_modal.copy_embed'
                                                defaultMessage='Copy HTML embed'
                                            />
                                        )}
                                    </Button>
                                )}
                            </div>

                            {isEmbedCopyError && embedHtml && (
                                <code
                                    className='ServerQRModal__urlPreview'
                                    data-testid='ServerQRModal__embedPreview'
                                >
                                    {embedHtml}
                                </code>
                            )}

                            {hasCopyError && (
                                <p
                                    role='alert'
                                    className='ServerQRModal__error'
                                    data-testid='ServerQRModal__copyError'
                                >
                                    <FormattedMessage
                                        id='server_qr_modal.error.copy_failed'
                                        defaultMessage="Couldn't copy automatically. Select the text above to copy it manually."
                                    />
                                </p>
                            )}
                        </>
                    ) : (
                        <p
                            role='alert'
                            className='ServerQRModal__error'
                        >
                            <FormattedMessage
                                id='server_qr_modal.error.site_url_missing'
                                defaultMessage='Server URL (SiteURL) must be configured before generating a QR code.'
                            />
                        </p>
                    )}
                </div>
            </div>
        </GenericModal>
    );
}
