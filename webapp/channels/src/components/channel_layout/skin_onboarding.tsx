// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useEffect, useRef, useState} from 'react';
import {defineMessages, useIntl} from 'react-intl';
import {useDispatch, useSelector} from 'react-redux';

import type {ClientError} from '@mattermost/client';
import {Button} from '@mattermost/compass-ui/components/button';

import {PreferenceTypes} from 'mattermost-redux/action_types';
import {getMyPreferences} from 'mattermost-redux/actions/preferences';
import {Client4} from 'mattermost-redux/client';
import {Preferences} from 'mattermost-redux/constants';
import {hasConversationRows, onboardingChoices, onboardingPreferences, resolveSkin, type AppearanceMode} from 'mattermost-redux/constants/skin_engine';
import {getConfig} from 'mattermost-redux/selectors/entities/general';
import {get, getThemePreferences} from 'mattermost-redux/selectors/entities/preferences';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {fonts} from 'utils/chat_skin';

import type {GlobalState} from 'types/store';

import './skin_onboarding.scss';

const messages = defineMessages({
    title: {id: 'skinOnboarding.title', defaultMessage: 'Choose your look'},
    hint: {id: 'skinOnboarding.hint', defaultMessage: 'You can change this anytime in Settings → Display.'},
    system: {id: 'skinOnboarding.system', defaultMessage: 'System'},
    light: {id: 'skinOnboarding.light', defaultMessage: 'Light'},
    dark: {id: 'skinOnboarding.dark', defaultMessage: 'Dark'},
    all: {id: 'skinOnboarding.all', defaultMessage: 'All themes'},
    next: {id: 'skinOnboarding.next', defaultMessage: 'Continue'},
    skip: {id: 'skinOnboarding.skip', defaultMessage: 'Skip'},
    sample: {id: 'skinOnboarding.sample', defaultMessage: 'Ready for the demo?'},
    reply: {id: 'skinOnboarding.reply', defaultMessage: 'Let’s go!'},
    error: {id: 'skinOnboarding.error', defaultMessage: 'Could not save. Try again or skip for now.'},
    reloadError: {id: 'skinOnboarding.reloadError', defaultMessage: 'Could not load your saved appearance. Check your connection and try again.'},
    retry: {id: 'skinOnboarding.retry', defaultMessage: 'Retry'},
});

export default function SkinOnboarding() {
    const userId = useSelector((state: GlobalState) => {
        const pending = get(state, Preferences.CATEGORY_DISPLAY_SETTINGS, 'skin_onboarding') === 'pending';
        return pending && !getThemePreferences(state).length ? getCurrentUserId(state) : undefined;
    });
    if (!userId) {
        return null;
    }
    return (
        <Picker
            key={userId}
            userId={userId}
        />
    );
}

function Picker({userId}: {userId: string}) {
    const {formatMessage} = useIntl();
    const t = (key: keyof typeof messages) => formatMessage(messages[key]);
    const config = useSelector(getConfig);
    const dispatch = useDispatch();
    const dialog = useRef<HTMLDialogElement>(null);
    const [dark, setDark] = useState(() => Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches));
    const [mode, setMode] = useState<AppearanceMode>('system');
    const [family, setFamily] = useState('default');
    const [all, setAll] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<'save' | 'reload'>();
    const [hidden, setHidden] = useState(false);
    const reloadOnly = failure === 'reload';
    const choicesDisabled = busy || reloadOnly;
    const allowed = config.AllowedThemes?.split(',').map((id) => id.trim()).filter(Boolean);
    const choices = (side: AppearanceMode) => onboardingChoices(allowed?.length ? allowed : Object.keys(Preferences.THEMES), side, dark, config.AllowCustomThemes !== 'false');
    const modes = (['system', 'light', 'dark'] as const).filter((side) => choices(side).length);
    const active = modes.includes(mode) ? mode : modes[0];
    const items = choices(active);
    const selected = items.find((item) => item.family === family) || items[0];
    const visible = !hidden && Boolean(selected);

    useEffect(() => {
        if (!visible) {
            return undefined;
        }
        const node = dialog.current!;
        node.showModal();
        const media = window.matchMedia?.('(prefers-color-scheme: dark)');
        const update = () => setDark(Boolean(media?.matches));
        media?.addEventListener('change', update);
        return () => {
            media?.removeEventListener('change', update);
            node.close();
        };
    }, [visible]);

    if (!visible) {
        return null;
    }

    const finish = async (skip: boolean) => {
        if (busy) {
            return;
        }
        if (reloadOnly && skip) {
            setHidden(true);
            return;
        }
        setBusy(true);
        if (!reloadOnly) {
            const prefs = onboardingPreferences(userId, skip ? undefined : {...Preferences.THEMES[selected.key], skin: selected.skin});
            try {
                await Client4.savePreferences(userId, prefs);
                dispatch({type: PreferenceTypes.RECEIVED_PREFERENCES, data: prefs});
                return;
            } catch (error) {
                if ((error as ClientError)?.status_code !== 409) {
                    setBusy(false);
                    setFailure('save');
                    setHidden(skip);
                    return;
                }
            }
        }

        // Another session already chose. Retry the read without resubmitting this choice.
        const {error} = await dispatch(getMyPreferences());
        setBusy(false);
        setFailure(error ? 'reload' : undefined);
        setHidden(!error);
    };

    return (
        <dialog
            ref={dialog}
            className='SkinWelcome'
            aria-labelledby='skin-title'
            onCancel={(event) => {
                event.preventDefault();
                finish(true);
            }}
        >
            <h1 id='skin-title'>{t('title')}</h1>
            <p>{t('hint')}</p>
            <div
                className='SkinWelcome__choices'
                role='group'
                aria-labelledby='skin-title'
            >
                {modes.length > 1 && <div className='SkinWelcome__modes'>
                    {modes.map((side) => (
                        <Button
                            key={side}
                            disabled={choicesDisabled}
                            emphasis={side === active ? 'primary' : 'quaternary'}
                            aria-pressed={side === active}
                            onClick={() => setMode(side)}
                        >
                            {t(side)}
                        </Button>
                    ))}
                </div>}
                <div className='SkinWelcome__grid'>
                    {items.slice(0, all ? items.length : 5).map((item) => {
                        const theme = Preferences.THEMES[item.key];
                        const profile = resolveSkin(theme);
                        const backgroundImage = [profile?.tile && `url("data:image/svg+xml,${encodeURIComponent(profile.tile)}")`, profile?.gradient.length && `linear-gradient(145deg, ${profile.gradient.join(', ')})`].filter(Boolean).join(',');
                        return (
                            <button
                                key={item.family}
                                disabled={choicesDisabled}
                                className='SkinWelcome__card'
                                aria-pressed={selected === item}
                                onClick={() => setFamily(item.family)}
                            >
                                <span
                                    aria-hidden='true'
                                    style={{backgroundColor: theme.centerChannelBg, color: theme.centerChannelColor, backgroundImage, fontFamily: fonts[profile?.font || 'default']}}
                                >
                                    <i
                                        className='SkinWelcome__sidebar'
                                        style={{background: theme.sidebarBg}}
                                    >
                                        {[theme.buttonBg, theme.sidebarText, theme.sidebarText].map((color, i) => (
                                            <i
                                                key={i}
                                                style={{color, borderRadius: hasConversationRows(profile?.navigation) ? '50%' : 2}}
                                            >
                                                {profile?.navigation === 'discord' ? '#' : ''}
                                            </i>
                                        ))}
                                    </i>
                                    <b style={{color: profile?.authors[0] || theme.linkColor}}>{'Alex'}</b>
                                    <span style={{backgroundColor: profile?.received, borderRadius: profile?.bubbleRadius}}>{t('sample')}</span>
                                    <span style={{backgroundColor: profile?.own, borderRadius: profile?.bubbleRadius}}>{t('reply')}</span>
                                </span>
                                {item.label}
                            </button>
                        );
                    })}
                    {!all && items.length > 5 && (
                        <Button
                            disabled={choicesDisabled}
                            emphasis='secondary'
                            onClick={() => setAll(true)}
                        >
                            {t('all')}
                        </Button>
                    )}
                </div>
            </div>
            {failure && <p role='alert'>{t(reloadOnly ? 'reloadError' : 'error')}</p>}
            <footer>
                <Button
                    disabled={busy}
                    emphasis='tertiary'
                    onClick={() => finish(true)}
                >
                    {t('skip')}
                </Button>
                <Button
                    disabled={busy}
                    onClick={() => finish(false)}
                >
                    {t(reloadOnly ? 'retry' : 'next')}
                </Button>
            </footer>
        </dialog>
    );
}
